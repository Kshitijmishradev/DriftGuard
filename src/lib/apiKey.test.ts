import { describe, expect, it } from "vitest";
import { generateApiKey, hashApiKey } from "./apiKey.js";

describe("apiKey", () => {
  it("generates a unique, high-entropy plaintext each call", () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.plaintext).not.toEqual(b.plaintext);
    expect(a.plaintext.startsWith("dg_live_")).toBe(true);
  });

  it("carries the 192 bits of entropy the security rationale assumes", () => {
    // base64url of 24 random bytes -> 32 chars, after the 8-char label.
    const { plaintext } = generateApiKey();
    expect(plaintext.length - "dg_live_".length).toBe(32);
  });

  it("derives the prefix from the plaintext's leading characters", () => {
    const { plaintext, prefix } = generateApiKey();
    expect(plaintext.startsWith(prefix)).toBe(true);
    expect(prefix.length).toBe(12);
  });

  it("hashing is deterministic — same plaintext always hashes the same way (needed for lookup)", () => {
    const { plaintext } = generateApiKey();
    expect(hashApiKey(plaintext)).toEqual(hashApiKey(plaintext));
  });

  it("never stores the plaintext as the hash", () => {
    const { plaintext, hash } = generateApiKey();
    expect(hash).not.toEqual(plaintext);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("different plaintexts hash differently", () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(hashApiKey(a.plaintext)).not.toEqual(hashApiKey(b.plaintext));
  });
});
