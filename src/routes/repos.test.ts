import { describe, expect, it, vi, beforeEach } from "vitest";
import request from "supertest";

vi.mock("../repositories/apiKeys.js", () => ({
  findActiveApiKeyByHash: vi.fn().mockResolvedValue({ id: "key-1", user_id: "user-1" }),
  touchApiKeyLastUsed: vi.fn().mockResolvedValue(undefined),
}));

const listReposForUser = vi.fn();
const findRepoByIdForUser = vi.fn();
vi.mock("../repositories/repos.js", () => ({
  listReposForUser: (...args: unknown[]) => listReposForUser(...args),
  findRepoByIdForUser: (...args: unknown[]) => findRepoByIdForUser(...args),
}));

const listEndpointsForRepo = vi.fn();
vi.mock("../repositories/endpoints.js", () => ({
  listEndpointsForRepo: (...args: unknown[]) => listEndpointsForRepo(...args),
}));

const listDocPagesForRepo = vi.fn();
vi.mock("../repositories/docPages.js", () => ({
  listDocPagesForRepo: (...args: unknown[]) => listDocPagesForRepo(...args),
}));

const listDriftEventsForRepo = vi.fn();
vi.mock("../repositories/driftEvents.js", () => ({
  listDriftEventsForRepo: (...args: unknown[]) => listDriftEventsForRepo(...args),
}));

const { buildApp } = await import("../index.js");

const AUTH_HEADER = "Bearer dg_live_test";
const REPO_ID = "22222222-2222-4222-a222-222222222222";

describe("GET /api/repos", () => {
  beforeEach(() => {
    listReposForUser.mockReset();
    findRepoByIdForUser.mockReset();
    listEndpointsForRepo.mockReset();
    listDocPagesForRepo.mockReset();
    listDriftEventsForRepo.mockReset();
  });

  it("lists active repos", async () => {
    listReposForUser.mockResolvedValue([{ id: "repo-1", owner: "acme", name: "widgets" }]);

    const res = await request(buildApp()).get("/api/repos").set("Authorization", AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.repos).toHaveLength(1);
    expect(res.body.repos[0].name).toBe("widgets");
  });

  it("404s for an unknown repo id", async () => {
    findRepoByIdForUser.mockResolvedValue(null);

    const res = await request(buildApp())
      .get("/api/repos/00000000-0000-0000-0000-000000000000")
      .set("Authorization", AUTH_HEADER);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("repo_not_found");
  });

  it("404s (not 500) for a malformed id, without ever reaching the database", async () => {
    // Postgres throws 22P02 on a non-uuid against a UUID column, which
    // used to fall through errorHandler's generic branch as a 500.
    const res = await request(buildApp()).get("/api/repos/not-a-uuid").set("Authorization", AUTH_HEADER);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("not_found");
    expect(findRepoByIdForUser).not.toHaveBeenCalled();
  });

  it("returns repo detail with summary counts", async () => {
    findRepoByIdForUser.mockResolvedValue({ id: REPO_ID, owner: "acme", name: "widgets" });
    listEndpointsForRepo.mockResolvedValue([{}, {}]);
    listDocPagesForRepo.mockResolvedValue([{}]);
    listDriftEventsForRepo.mockResolvedValue([{}, {}, {}]);

    const res = await request(buildApp()).get(`/api/repos/${REPO_ID}`).set("Authorization", AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.repo.id).toBe(REPO_ID);
    expect(res.body.summary).toEqual({ activeEndpoints: 2, docPages: 1, openDriftEvents: 3 });
    expect(listDriftEventsForRepo).toHaveBeenCalledWith(REPO_ID, "open");
  });

  it("scopes both routes to the authenticated user", async () => {
    listReposForUser.mockResolvedValue([]);
    await request(buildApp()).get("/api/repos").set("Authorization", AUTH_HEADER);
    expect(listReposForUser).toHaveBeenCalledWith("user-1");

    findRepoByIdForUser.mockResolvedValue(null);
    await request(buildApp()).get(`/api/repos/${REPO_ID}`).set("Authorization", AUTH_HEADER);
    expect(findRepoByIdForUser).toHaveBeenCalledWith("user-1", REPO_ID);
  });
});
