import { createHash } from "node:crypto";

/**
 * `users.github_id` is BIGINT UNIQUE NOT NULL because real users come
 * from GitHub OAuth. For local dev and demo seeding there's no OAuth
 * flow, so this derives a stable stand-in id from the username.
 *
 * Uses the first 6 bytes of a SHA-256 (48 bits, well inside BIGINT and
 * inside JS's safe-integer range) rather than a hand-rolled 32-bit
 * string hash: at 32 bits, a few thousand synthetic users would hit a
 * birthday collision, and a collision here doesn't fail loudly — it
 * silently hands one person another person's account, because
 * `upsertUser` would treat them as the same GitHub identity.
 *
 * Deliberately offset into a high range so a synthetic id can never
 * collide with a real GitHub user id, which are small and sequential.
 */
const SYNTHETIC_ID_FLOOR = 1_000_000_000_000;

export function syntheticGithubId(username: string): number {
  const digest = createHash("sha256").update(username).digest();
  return SYNTHETIC_ID_FLOOR + digest.readUIntBE(0, 6);
}
