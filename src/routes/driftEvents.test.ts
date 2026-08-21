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

const listDriftEventsPage = vi.fn();
const updateDriftEventStatusForUser = vi.fn();
vi.mock("../repositories/driftEvents.js", () => ({
  listDriftEventsForRepo: vi.fn(),
  listDriftEventsPage: (...args: unknown[]) => listDriftEventsPage(...args),
  updateDriftEventStatusForUser: (...args: unknown[]) => updateDriftEventStatusForUser(...args),
}));

const { buildApp } = await import("../index.js");

const AUTH_HEADER = "Bearer dg_live_test";
const REPO_ID = "11111111-1111-4111-a111-111111111111";
const EVENT_ID = "33333333-3333-4333-a333-333333333333";

describe("GET /api/drift-events", () => {
  beforeEach(() => {
    findRepoByIdForUser.mockReset();
    listDriftEventsPage.mockReset();
    listDriftEventsPage.mockResolvedValue({ items: [], nextCursor: null });
  });

  it("400s without a repoId query param", async () => {
    const res = await request(buildApp()).get("/api/drift-events").set("Authorization", AUTH_HEADER);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_request");
  });

  it("scopes the repo ownership check to the authenticated user", async () => {
    findRepoByIdForUser.mockResolvedValue({ id: REPO_ID });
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
    listDriftEventsPage.mockResolvedValue({
      items: [{ id: EVENT_ID, status: "open" }],
      nextCursor: null,
    });

    const res = await request(buildApp())
      .get(`/api/drift-events?repoId=${REPO_ID}&status=open`)
      .set("Authorization", AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.driftEvents).toHaveLength(1);
    expect(res.body.nextCursor).toBeNull();
    expect(listDriftEventsPage).toHaveBeenCalledWith({
      repoId: REPO_ID,
      status: "open",
      limit: 50,
      cursor: null,
    });
  });

  it("applies a default page size and clamps an oversized one", async () => {
    findRepoByIdForUser.mockResolvedValue({ id: REPO_ID });

    await request(buildApp()).get(`/api/drift-events?repoId=${REPO_ID}`).set("Authorization", AUTH_HEADER);
    expect(listDriftEventsPage.mock.calls[0][0].limit).toBe(50);

    await request(buildApp())
      .get(`/api/drift-events?repoId=${REPO_ID}&limit=9999`)
      .set("Authorization", AUTH_HEADER);
    // An unbounded page size is the thing pagination exists to prevent,
    // so a caller asking for one gets the ceiling, not their number.
    expect(listDriftEventsPage.mock.calls[1][0].limit).toBe(200);
  });

  it("passes a decoded cursor through and hands the next one back", async () => {
    findRepoByIdForUser.mockResolvedValue({ id: REPO_ID });
    listDriftEventsPage.mockResolvedValue({ items: [], nextCursor: "next-page-cursor" });

    const cursor = Buffer.from("2026-08-21T00:00:00.000Z|" + EVENT_ID, "utf8").toString("base64url");
    const res = await request(buildApp())
      .get(`/api/drift-events?repoId=${REPO_ID}&cursor=${cursor}`)
      .set("Authorization", AUTH_HEADER);

    expect(listDriftEventsPage.mock.calls[0][0].cursor).toEqual({
      createdAt: "2026-08-21T00:00:00.000Z",
      id: EVENT_ID,
    });
    expect(res.body.nextCursor).toBe("next-page-cursor");
  });

  it("treats a corrupt cursor as no cursor rather than failing the request", async () => {
    findRepoByIdForUser.mockResolvedValue({ id: REPO_ID });

    const res = await request(buildApp())
      .get(`/api/drift-events?repoId=${REPO_ID}&cursor=!!!not-base64!!!`)
      .set("Authorization", AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(listDriftEventsPage.mock.calls[0][0].cursor).toBeNull();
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
