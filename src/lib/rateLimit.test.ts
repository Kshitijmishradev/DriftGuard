import { describe, expect, it } from "vitest";
import { consume, newBucket, type RateLimitPolicy } from "./rateLimit.js";

// Small numbers so the arithmetic is checkable by hand.
const POLICY: RateLimitPolicy = { capacity: 3, refillPerSecond: 1 };
const T0 = 1_000_000;

describe("token bucket", () => {
  it("allows a burst up to capacity", () => {
    let state = newBucket(POLICY, T0);
    for (let i = 0; i < POLICY.capacity; i++) {
      const decision = consume(state, POLICY, T0);
      expect(decision.allowed, `request ${i + 1}`).toBe(true);
      state = decision.state;
    }
  });

  it("refuses once the burst is spent", () => {
    let state = newBucket(POLICY, T0);
    for (let i = 0; i < POLICY.capacity; i++) state = consume(state, POLICY, T0).state;

    const decision = consume(state, POLICY, T0);
    expect(decision.allowed).toBe(false);
    expect(decision.remaining).toBe(0);
  });

  it("tells a refused caller how long to wait, and never says zero", () => {
    // A Retry-After of 0 just produces another rejected request a
    // millisecond later.
    let state = newBucket(POLICY, T0);
    for (let i = 0; i < POLICY.capacity; i++) state = consume(state, POLICY, T0).state;

    const decision = consume(state, POLICY, T0);
    expect(decision.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("refills continuously rather than in steps", () => {
    let state = newBucket(POLICY, T0);
    for (let i = 0; i < POLICY.capacity; i++) state = consume(state, POLICY, T0).state;

    // Half a token later: still refused.
    expect(consume(state, POLICY, T0 + 500).allowed).toBe(false);
    // A full token later: allowed again.
    expect(consume(state, POLICY, T0 + 1000).allowed).toBe(true);
  });

  it("never refills past capacity, however long the caller is idle", () => {
    // A fixed window would let someone bank a day of unused allowance
    // and spend it in one second; a bucket caps what can be saved up.
    let state = newBucket(POLICY, T0);
    state = consume(state, POLICY, T0).state;

    const afterAnHour = consume(state, POLICY, T0 + 3_600_000);
    expect(afterAnHour.allowed).toBe(true);
    expect(afterAnHour.remaining).toBe(POLICY.capacity - 1);
  });

  it("holds the sustained rate across a long run", () => {
    // 10 seconds at 1 token/sec, after the initial burst of 3, should
    // permit 13 requests total and no more.
    let state = newBucket(POLICY, T0);
    let allowed = 0;
    for (let ms = 0; ms <= 10_000; ms += 100) {
      const decision = consume(state, POLICY, T0 + ms);
      state = decision.state;
      if (decision.allowed) allowed++;
    }
    expect(allowed).toBe(13);
  });

  it("treats a clock that moves backwards as no elapsed time", () => {
    // NTP corrections happen; a negative interval must not mint tokens.
    let state = newBucket(POLICY, T0);
    for (let i = 0; i < POLICY.capacity; i++) state = consume(state, POLICY, T0).state;

    expect(consume(state, POLICY, T0 - 60_000).allowed).toBe(false);
  });
});
