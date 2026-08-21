import { describe, expect, it, vi, beforeEach } from "vitest";
import request from "supertest";

const KEY_ID = "44444444-4444-4444-a444-444444444444";
const OTHER_KEY_ID = "55555555-5555-4555-a555-555555555555";
const findActiveApiKeyByHash = vi.fn().mockResolvedValue({ id: KEY_ID, user_id: "user-1" });
const touchApiKeyLastUsed = vi.fn().mockResolvedValue(undefined);
const listApiKeysForUser = vi.fn();
const createApiKey = vi.fn();
const revokeApiKey = vi.fn();
vi.mock("../repositories/apiKeys.js", () => ({
  findActiveApiKeyByHash: (...args: unknown[]) => findActiveApiKeyByHash(...args),
  touchApiKeyLastUsed: (...args: unknown[]) => touchApiKeyLastUsed(...args),
  listApiKeysForUser: (...args: unknown[]) => listApiKeysForUser(...args),
  createApiKey: (...args: unknown[]) => createApiKey(...args),
  revokeApiKey: (...args: unknown[]) => revokeApiKey(...args),
}));

const { buildApp } = await import("../index.js");

const AUTH_HEADER = "Bearer dg_live_test";

describe("/api/api-keys", () => {
  beforeEach(() => {
    listApiKeysForUser.mockReset();
    createApiKey.mockReset();
    revokeApiKey.mockReset();
  });

  it("GET / never leaks key_hash, only the redacted prefix", async () => {
    listApiKeysForUser.mockResolvedValue([
      {
        id: "key-1",
        name: "local dev",
        key_hash: "super-secret-should-never-leave-the-server",
        key_prefix: "dg_live_ab12",
        last_used_at: null,
        created_at: "2026-01-01T00:00:00Z",
        revoked_at: null,
      },
    ]);

    const res = await request(buildApp()).get("/api/api-keys").set("Authorization", AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.apiKeys[0].prefix).toBe("dg_live_ab12");
    expect(JSON.stringify(res.body)).not.toContain("super-secret-should-never-leave-the-server");
  });

  it("POST / creates a key and returns the plaintext exactly once", async () => {
    createApiKey.mockResolvedValue({
      row: { id: "key-2", name: "ci bot", key_prefix: "dg_live_zz99", created_at: "2026-01-01T00:00:00Z" },
      plaintext: "dg_live_the-actual-secret",
    });

    const res = await request(buildApp())
      .post("/api/api-keys")
      .set("Authorization", AUTH_HEADER)
      .send({ name: "ci bot" });

    expect(res.status).toBe(201);
    expect(res.body.key).toBe("dg_live_the-actual-secret");
    expect(createApiKey).toHaveBeenCalledWith("user-1", "ci bot");
  });

  it("POST / rejects an empty name", async () => {
    const res = await request(buildApp()).post("/api/api-keys").set("Authorization", AUTH_HEADER).send({ name: "" });
    expect(res.status).toBe(400);
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it("DELETE /:id 404s when the key isn't found (or isn't yours)", async () => {
    revokeApiKey.mockResolvedValue(false);
    const res = await request(buildApp()).delete(`/api/api-keys/${OTHER_KEY_ID}`).set("Authorization", AUTH_HEADER);
    expect(res.status).toBe(404);
  });

  it("DELETE /:id revokes a different key you own", async () => {
    revokeApiKey.mockResolvedValue(true);
    const res = await request(buildApp()).delete(`/api/api-keys/${OTHER_KEY_ID}`).set("Authorization", AUTH_HEADER);
    expect(res.status).toBe(204);
    expect(revokeApiKey).toHaveBeenCalledWith(OTHER_KEY_ID, "user-1");
  });

  it("DELETE /:id refuses to revoke the key being used for this request", async () => {
    // Otherwise a single-key user can 204 themselves out of the API
    // entirely, including out of POST / to mint a replacement.
    const res = await request(buildApp()).delete(`/api/api-keys/${KEY_ID}`).set("Authorization", AUTH_HEADER);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("cannot_revoke_active_key");
    expect(revokeApiKey).not.toHaveBeenCalled();
  });

  it("DELETE /:id 404s (not 500) on a malformed id", async () => {
    const res = await request(buildApp()).delete("/api/api-keys/not-a-uuid").set("Authorization", AUTH_HEADER);
    expect(res.status).toBe(404);
    expect(revokeApiKey).not.toHaveBeenCalled();
  });
});
