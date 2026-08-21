import { randomBytes, createHmac } from "node:crypto";
import { env } from "../config/env.js";

/**
 * API keys are high-entropy random tokens, not user-chosen passwords —
 * that distinction is why this uses HMAC-SHA256 keyed by a server-side
 * secret (API_KEY_SALT) instead of bcrypt/argon2.
 *
 * Password hashing is slow *on purpose*, to blunt offline brute-force
 * guessing of a low-entropy human-chosen secret. These tokens carry 192
 * bits of entropy from `randomBytes(24)` — there is nothing to guess, so
 * the slowness would buy nothing and cost a hash on every request. What
 * does matter is that a leaked `api_keys` table can't be turned back
 * into working credentials, and a *keyed* hash gives that: without
 * API_KEY_SALT an attacker can't even confirm a guess.
 */
const KEY_PREFIX_LENGTH = 12;

export interface GeneratedApiKey {
  /** The full secret — shown to the user exactly once, never stored. */
  plaintext: string;
  /** First 12 chars of the plaintext ("dg_live_" + 4 random), stored for display/identification only. */
  prefix: string;
  /** HMAC-SHA256(plaintext) keyed by API_KEY_SALT — what actually gets stored. */
  hash: string;
}

export function generateApiKey(): GeneratedApiKey {
  const plaintext = `dg_live_${randomBytes(24).toString("base64url")}`;
  return {
    plaintext,
    prefix: plaintext.slice(0, KEY_PREFIX_LENGTH),
    hash: hashApiKey(plaintext),
  };
}

export function hashApiKey(plaintext: string): string {
  return createHmac("sha256", env.API_KEY_SALT).update(plaintext).digest("hex");
}
