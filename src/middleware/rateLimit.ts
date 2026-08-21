import type { NextFunction, Request, Response } from "express";
import { consume, newBucket, type BucketState, type RateLimitPolicy } from "../lib/rateLimit.js";

/**
 * Per-API-key rate limiting.
 *
 * Keyed on the authenticated user rather than the IP, because that is
 * what actually needs protecting here: agents are the primary caller,
 * they run unattended, and a loop that forgets to stop will hammer one
 * key from one address. IP limiting would also punish every user behind
 * a shared egress for one bad neighbour.
 *
 * Storage is a process-local Map, which is honest about its scope: with
 * two API processes behind a load balancer each enforces the limit
 * independently, so the effective ceiling is the limit times the process
 * count. That is acceptable for a limit whose job is to stop runaway
 * loops rather than to meter billing, and the pure policy in
 * lib/rateLimit.ts is written so moving the counter into Redis (already
 * a dependency, for BullMQ) is a change of storage and not of behaviour.
 */

const DEFAULT_POLICY: RateLimitPolicy = {
  // Enough headroom for an agent paging through results or firing a
  // handful of MCP tool calls back to back...
  capacity: 120,
  // ...settling to 120/minute sustained.
  refillPerSecond: 2,
};

/** Evicted rather than kept forever — an idle key's bucket is just the full bucket. */
const IDLE_EVICTION_MS = 10 * 60 * 1000;

interface Entry {
  state: BucketState;
  lastSeenMs: number;
}

export function createRateLimiter(policy: RateLimitPolicy = DEFAULT_POLICY) {
  const buckets = new Map<string, Entry>();
  let lastSweepMs = 0;

  return function rateLimit(req: Request, res: Response, next: NextFunction) {
    // Unauthenticated requests are rejected by authenticateApiKey before
    // they reach here; if one somehow does, there is no sensible key to
    // meter it against, so let it through to be refused properly.
    const key = req.userId;
    if (!key) return next();

    const nowMs = Date.now();
    sweep(buckets, nowMs, () => lastSweepMs, (v) => (lastSweepMs = v));

    const entry = buckets.get(key);
    const decision = consume(entry?.state ?? newBucket(policy, nowMs), policy, nowMs);
    buckets.set(key, { state: decision.state, lastSeenMs: nowMs });

    res.setHeader("X-RateLimit-Limit", String(policy.capacity));
    res.setHeader("X-RateLimit-Remaining", String(decision.remaining));

    if (!decision.allowed) {
      res.setHeader("Retry-After", String(decision.retryAfterSeconds));
      res.status(429).json({
        error: "rate_limit_exceeded",
        // Says what to do, not just what went wrong — the caller is
        // usually a program, and a program can act on this number.
        message: `Too many requests. Retry in ${decision.retryAfterSeconds}s.`,
        retryAfterSeconds: decision.retryAfterSeconds,
      });
      return;
    }

    next();
  };
}

/**
 * Amortised cleanup on request, rather than a setInterval: a timer would
 * keep the event loop alive and make the module awkward to import from a
 * test. Runs at most once a minute.
 */
function sweep(
  buckets: Map<string, Entry>,
  nowMs: number,
  getLastSweep: () => number,
  setLastSweep: (v: number) => void
): void {
  if (nowMs - getLastSweep() < 60_000) return;
  setLastSweep(nowMs);

  for (const [key, entry] of buckets) {
    if (nowMs - entry.lastSeenMs > IDLE_EVICTION_MS) buckets.delete(key);
  }
}
