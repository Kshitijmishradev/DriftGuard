/**
 * A token bucket, kept deliberately free of timers, globals and I/O so
 * the policy can be unit-tested by passing a clock instead of sleeping.
 *
 * Token bucket rather than a fixed window because fixed windows let a
 * caller spend their whole allowance in the last second of one window
 * and again in the first second of the next — twice the intended rate,
 * right at the boundary. A bucket refills continuously, so the limit
 * holds no matter where the requests land, while still absorbing a burst
 * up to its capacity.
 */

export interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  /** Seconds until at least one token is available. Zero when allowed. */
  retryAfterSeconds: number;
  state: BucketState;
}

export interface RateLimitPolicy {
  /** Bucket size — the largest burst permitted from a cold start. */
  capacity: number;
  /** Sustained rate. Capacity and refill together define the long-run limit. */
  refillPerSecond: number;
}

export function newBucket(policy: RateLimitPolicy, nowMs: number): BucketState {
  return { tokens: policy.capacity, lastRefillMs: nowMs };
}

/**
 * Pure: takes the current bucket and returns the next one. The caller
 * owns storage, which is what lets the same logic sit behind an
 * in-memory map today and Redis later without the policy changing.
 */
export function consume(
  state: BucketState,
  policy: RateLimitPolicy,
  nowMs: number
): RateLimitDecision {
  const elapsedSeconds = Math.max(0, (nowMs - state.lastRefillMs) / 1000);
  const refilled = Math.min(policy.capacity, state.tokens + elapsedSeconds * policy.refillPerSecond);

  if (refilled < 1) {
    const deficit = 1 - refilled;
    return {
      allowed: false,
      remaining: 0,
      // Rounded up: telling a caller to retry in 0 seconds when they
      // cannot yet succeed just produces another rejected request.
      retryAfterSeconds: Math.max(1, Math.ceil(deficit / policy.refillPerSecond)),
      // State is returned UNCHANGED on refusal, which matters more than
      // it looks. Rebasing lastRefillMs on every call means the refill
      // is recomputed from a moving base, and the floating-point error
      // in each `elapsed * rate` compounds — a caller polling every
      // 100ms accumulated enough drift to lose roughly one request per
      // thousand, always in the direction of refusing traffic it should
      // have allowed. Leaving the base fixed until a token is actually
      // spent keeps `elapsed` a single exact subtraction.
      state,
    };
  }

  const next = { tokens: refilled - 1, lastRefillMs: nowMs };
  return {
    allowed: true,
    remaining: Math.floor(next.tokens),
    retryAfterSeconds: 0,
    state: next,
  };
}
