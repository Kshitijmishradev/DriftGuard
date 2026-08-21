import { describe, expect, it, vi, beforeEach } from "vitest";
import request from "supertest";

vi.mock("../repositories/apiKeys.js", () => ({
  findActiveApiKeyByHash: vi.fn().mockResolvedValue({ id: "key-1", user_id: "user-1" }),
  touchApiKeyLastUsed: vi.fn().mockResolvedValue(undefined),
}));

const findRepoByIdForUser = vi.fn();
vi.mock("../repositories/repos.js", () => ({
  listReposForUser: vi.fn(),
  findRepoByIdForUser: (...args: unknown[]) => findRepoByIdForUser(...args),
}));
vi.mock("../repositories/endpoints.js", () => ({ listEndpointsForRepo: vi.fn() }));
vi.mock("../repositories/docPages.js", () => ({ listDocPagesForRepo: vi.fn() }));

const listDriftEventsForRepo = vi.fn();
const updateDriftEventStatusForUser = vi.fn();
vi.mock("../repositories/driftEvents.js", () => ({
  listDriftEventsForRepo: (...args: unknown[]) => listDriftEventsForRepo(...args),
  updateDriftEventStatusForUser: (...args: unknown[]) => updateDriftEventStatusForUser(...args),
}));

const { buildApp } = await import("../index.js");

const AUTH_HEADER = "Bearer dg_live_test";
const REPO_ID = "11111111-1111-4111-a111-111111111111";
const EVENT_ID = "33333333-3333-4333-a333-333333333333";

describe("GET /api/drift-events", () => {
  beforeEach(() => {
    findRepoByIdForUser.mockReset();
    listDriftEventsForRepo.mockReset();
  });

  it("400s without a repoId query param", async () => {
    const res = await request(buildApp()).get("/api/drift-events").set("Authorization", AUTH_HEADER);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_request");
  });

  it("scopes the repo ownership check to the authenticated user", async () => {
    findRepoByIdForUser.mockResolvedValue({ id: REPO_ID });
    listDriftEventsForRepo.mockResolvedValue([]);
    await request(buildApp()).get(`/api/drift-events?repoId=${REPO_ID}`).set("Authorization", AUTH_HEADER);
    expect(findRepoByIdForUser).toHaveBeenCalledWith("user-1", REPO_ID);
  });

  it("404s when the repo doesn't exist (or belongs to someone else)", async () => {
    findRepoByIdForUser.mockResolvedValue(null);
    const res = await request(buildApp())
      .get(`/api/drift-events?repoId=${REPO_ID}`)
      .set("Authorization", AUTH_HEADER);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("repo_not_found");
  });

  it("lists drift events for a known repo, optionally filtered by status", async () => {
    findRepoByIdForUser.mockResolvedValue({ id: REPO_ID });
    listDriftEventsForRepo.mockResolvedValue([{ id: EVENT_ID, status: "open" }]);

    const res = await request(buildApp())
      .get(`/api/drift-events?repoId=${REPO_ID}&status=open`)
      .set("Authorization", AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.driftEvents).toHaveLength(1);
    expect(listDriftEventsForRepo).toHaveBeenCalledWith(REPO_ID, "open");
  });
});

describe("PATCH /api/drift-events/:id", () => {
  beforeEach(() => {
    updateDriftEventStatusForUser.mockReset();
  });

  it("400s on an invalid status value", async () => {
    const res = await request(buildApp())
      .patch(`/api/drift-events/${EVENT_ID}`)
      .set("Authorization", AUTH_HEADER)
      .send({ status: "not_a_real_status" });
    expect(res.status).toBe(400);
  });

  it("404s (not 500) on a malformed id, without reaching the database", async () => {
    const res = await request(buildApp())
      .patch("/api/drift-events/not-a-uuid")
      .set("Authorization", AUTH_HEADER)
      .send({ status: "resolved" });
    expect(res.status).toBe(404);
    expect(updateDriftEventStatusForUser).not.toHaveBeenCalled();
  });

  it("404s for an unknown drift event, or one belonging to another user", async () => {
    updateDriftEventStatusForUser.mockResolvedValue(null);
    const res = await request(buildApp())
      .patch(`/api/drift-events/${EVENT_ID}`)
      .set("Authorization", AUTH_HEADER)
      .send({ status: "resolved" });
    expect(res.status).toBe(404);
  });

  it("updates status for a drift event the caller owns", async () => {
    updateDriftEventStatusForUser.mockResolvedValue({ id: EVENT_ID, status: "resolved" });

    const res = await request(buildApp())
      .patch(`/api/drift-events/${EVENT_ID}`)
      .set("Authorization", AUTH_HEADER)
      .send({ status: "resolved" });

    expect(res.status).toBe(200);
    expect(res.body.driftEvent.status).toBe("resolved");
    // The user id is part of the UPDATE's WHERE clause — ownership and
    // the write happen in one statement, no read-then-write window.
    expect(updateDriftEventStatusForUser).toHaveBeenCalledWith("user-1", EVENT_ID, "resolved");
  });
});
