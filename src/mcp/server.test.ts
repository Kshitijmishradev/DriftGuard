import { describe, expect, it, vi, beforeEach } from "vitest";
import request from "supertest";

/**
 * Regression tests for the hole Phase 4.1 closed: the MCP server used
 * to serve every tool — including the report_doc_issue *write* — to
 * anyone who could reach its port, because auth was added to the REST
 * API only and the MCP server is a separate Express app.
 *
 * These run without Postgres/Mongo/Ollama on purpose. The smoke test
 * covers the same ground against real services, but a security check
 * that only runs when three daemons happen to be up is one that
 * quietly stops running.
 */
const findActiveApiKeyByHash = vi.fn();
vi.mock("../repositories/apiKeys.js", () => ({
  findActiveApiKeyByHash: (...args: unknown[]) => findActiveApiKeyByHash(...args),
  touchApiKeyLastUsed: vi.fn().mockResolvedValue(undefined),
}));

const findRepoByOwnerAndNameForUser = vi.fn().mockResolvedValue(null);
vi.mock("../repositories/repos.js", () => ({
  findRepoByOwnerAndNameForUser: (...args: unknown[]) => findRepoByOwnerAndNameForUser(...args),
}));
vi.mock("../repositories/docPages.js", () => ({
  getDocPageByPath: vi.fn(),
  listDocPagesForRepo: vi.fn(),
  searchDocPagesByEmbedding: vi.fn(),
}));
vi.mock("../repositories/driftEvents.js", () => ({
  listDriftEventsForRepo: vi.fn(),
  createDriftEvent: vi.fn(),
  hasOpenDriftEventForDocPage: vi.fn(),
}));
vi.mock("../services/snapshots.js", () => ({ getDocSnapshotContent: vi.fn() }));
vi.mock("../services/embeddings.js", () => ({ embedText: vi.fn() }));

const { buildMcpApp } = await import("./server.js");

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

const toolsListBody = { jsonrpc: "2.0", id: 1, method: "tools/list" };

describe("MCP server authentication", () => {
  beforeEach(() => {
    findActiveApiKeyByHash.mockReset();
    findRepoByOwnerAndNameForUser.mockClear();
  });

  it("rejects a request with no Authorization header", async () => {
    const res = await request(buildMcpApp()).post("/mcp").set(MCP_HEADERS).send(toolsListBody);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe(-32001);
    expect(findActiveApiKeyByHash).not.toHaveBeenCalled();
  });

  it("rejects a request with an invalid key", async () => {
    findActiveApiKeyByHash.mockResolvedValue(null);

    const res = await request(buildMcpApp())
      .post("/mcp")
      .set({ ...MCP_HEADERS, Authorization: "Bearer dg_live_bogus" })
      .send(toolsListBody);

    expect(res.status).toBe(401);
  });

  it("rejects the unauthenticated WRITE path too, not just reads", async () => {
    const res = await request(buildMcpApp())
      .post("/mcp")
      .set(MCP_HEADERS)
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "report_doc_issue",
          arguments: { owner: "acme", repo: "private", path: "docs/x.mdx", issue: "injected" },
        },
      });

    expect(res.status).toBe(401);
  });

  it("serves tools/list to a valid key", async () => {
    findActiveApiKeyByHash.mockResolvedValue({ id: "key-1", user_id: "user-1" });

    const res = await request(buildMcpApp())
      .post("/mcp")
      .set({ ...MCP_HEADERS, Authorization: "Bearer dg_live_real" })
      .send(toolsListBody);

    expect(res.status).toBe(200);
    expect(res.text).toContain("get_current_docs");
    expect(res.text).toContain("search_docs");
    expect(res.text).toContain("report_doc_issue");
  });

  it("scopes tool queries to the key's user, not to owner/repo alone", async () => {
    findActiveApiKeyByHash.mockResolvedValue({ id: "key-1", user_id: "user-42" });

    await request(buildMcpApp())
      .post("/mcp")
      .set({ ...MCP_HEADERS, Authorization: "Bearer dg_live_real" })
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_current_docs", arguments: { owner: "acme", repo: "widgets" } },
      });

    // owner/repo are public strings — the user id is what makes this
    // a scoped lookup rather than an open read of any tracked repo.
    expect(findRepoByOwnerAndNameForUser).toHaveBeenCalledWith("user-42", "acme", "widgets");
  });
});
