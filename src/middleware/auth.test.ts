import { describe, expect, it, vi, beforeEach } from "vitest";
import request from "supertest";

const findActiveApiKeyByHash = vi.fn();
const touchApiKeyLastUsed = vi.fn().mockResolvedValue(undefined);
vi.mock("../repositories/apiKeys.js", () => ({
  findActiveApiKeyByHash: (...args: unknown[]) => findActiveApiKeyByHash(...args),
  touchApiKeyLastUsed: (...args: unknown[]) => touchApiKeyLastUsed(...args),
}));

const listReposForUser = vi.fn().mockResolvedValue([]);
vi.mock("../repositories/repos.js", () => ({
  listReposForUser: (...args: unknown[]) => listReposForUser(...args),
  findRepoByIdForUser: vi.fn(),
}));
vi.mock("../repositories/endpoints.js", () => ({ listEndpointsForRepo: vi.fn() }));
vi.mock("../repositories/docPages.js", () => ({ listDocPagesForRepo: vi.fn() }));
vi.mock("../repositories/driftEvents.js", () => ({
  listDriftEventsForRepo: vi.fn(),
  updateDriftEventStatusForUser: vi.fn(),
}));

// Imported after the mocks above so the router picks up the mocked repositories.
const { buildApp } = await import("../index.js");

describe("requireApiKey (via GET /api/repos)", () => {
  beforeEach(() => {
    findActiveApiKeyByHash.mockReset();
    touchApiKeyLastUsed.mockClear();
  });

  it("401s with no Authorization header", async () => {
    const res = await request(buildApp()).get("/api/repos");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("missing_api_key");
  });

  it("401s as invalid (not missing) when a non-Bearer header IS sent", async () => {
    // The two codes are distinguished on purpose: "you sent nothing" and
    // "you sent something unusable" are different debugging problems,
    // and telling them apart leaks nothing the client doesn't know.
    const res = await request(buildApp()).get("/api/repos").set("Authorization", "Basic abc123");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("invalid_api_key");
  });

  it("401s when the key doesn't match any active row", async () => {
    findActiveApiKeyByHash.mockResolvedValue(null);
    const res = await request(buildApp()).get("/api/repos").set("Authorization", "Bearer dg_live_bogus");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("invalid_api_key");
  });

  it("passes through and stamps last_used_at when the key is valid", async () => {
    findActiveApiKeyByHash.mockResolvedValue({ id: "key-1", user_id: "user-1" });
    const res = await request(buildApp()).get("/api/repos").set("Authorization", "Bearer dg_live_real");
    expect(res.status).toBe(200);
    expect(touchApiKeyLastUsed).toHaveBeenCalledWith("key-1");
  });

  it("accepts a lowercase scheme token (RFC 7235 says it's case-insensitive)", async () => {
    findActiveApiKeyByHash.mockResolvedValue({ id: "key-1", user_id: "user-1" });
    const res = await request(buildApp()).get("/api/repos").set("Authorization", "bearer dg_live_real");
    expect(res.status).toBe(200);
  });

  it("scopes the query to the authenticated user rather than listing everything", async () => {
    findActiveApiKeyByHash.mockResolvedValue({ id: "key-1", user_id: "user-42" });
    await request(buildApp()).get("/api/repos").set("Authorization", "Bearer dg_live_real");
    expect(listReposForUser).toHaveBeenCalledWith("user-42");
  });
});

describe("unmatched routes", () => {
  it("return JSON, not Express's default HTML page", async () => {
    findActiveApiKeyByHash.mockResolvedValue({ id: "key-1", user_id: "user-1" });
    const res = await request(buildApp()).get("/api/nonexistent").set("Authorization", "Bearer dg_live_real");
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body.error).toBe("not_found");
  });
});
