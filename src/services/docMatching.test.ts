import { describe, expect, it } from "vitest";
import {
  findReferencingDocPages,
  needsSemanticCheck,
  docPagesToMarkVerified,
  type DocVerdictTally,
} from "./docMatching.js";

describe("findReferencingDocPages", () => {
  const docs = [
    { id: "1", repo_id: "r", file_path: "docs/users.mdx", content_hash: "h", mongo_snapshot_id: "m", content: "## Users API\nGET /v1/users returns a list." },
    { id: "2", repo_id: "r", file_path: "docs/billing.mdx", content_hash: "h", mongo_snapshot_id: "m", content: "## Billing\nUnrelated content about invoices." },
    { id: "3", repo_id: "r", file_path: "docs/users-by-id.mdx", content_hash: "h", mongo_snapshot_id: "m", content: "Fetch a single user: GET /v1/users/:id" },
  ];

  it("finds an exact path match", () => {
    const matches = findReferencingDocPages({ path: "/v1/users", method: "get" }, docs);
    expect(matches.map((d) => d.file_path)).toEqual(["docs/users.mdx"]);
  });

  it("matches path-param endpoints against docs using a different placeholder style", () => {
    const matches = findReferencingDocPages({ path: "/v1/users/{id}", method: "get" }, docs);
    expect(matches.map((d) => d.file_path)).toEqual(["docs/users-by-id.mdx"]);
  });

  it("does NOT match a prefix path against a doc that only describes a more specific sub-path", () => {
    // "/v1/users" is a literal substring of "/v1/users/:id" — a naive
    // includes() check would wrongly attribute that doc to the
    // collection endpoint too. It shouldn't.
    const matches = findReferencingDocPages({ path: "/v1/users", method: "get" }, docs);
    expect(matches.map((d) => d.file_path)).not.toContain("docs/users-by-id.mdx");
  });

  it("does NOT treat a GET-only doc as documenting the POST on the same path", () => {
    // The most common real drift case there is: someone adds a method to
    // an existing path. Matching on path alone would call POST /v1/users
    // documented purely because a doc mentions GET /v1/users.
    const matches = findReferencingDocPages({ path: "/v1/users", method: "post" }, docs);
    expect(matches).toEqual([]);
  });

  it("counts a method-agnostic mention for any method", () => {
    // Prose that names the path but no verb shouldn't be punished for it.
    const prose = [
      {
        id: "4",
        repo_id: "r",
        file_path: "docs/overview.mdx",
        content_hash: "h",
        mongo_snapshot_id: "m",
        content: "The /v1/things endpoint is rate limited to 100 requests per minute.",
      },
    ];
    for (const method of ["get", "post", "delete"]) {
      const matches = findReferencingDocPages({ path: "/v1/things", method }, prose);
      expect(matches.map((d) => d.file_path), `method=${method}`).toEqual(["docs/overview.mdx"]);
    }
  });

  it("matches when the right method appears on any line mentioning the path", () => {
    const multi = [
      {
        id: "5",
        repo_id: "r",
        file_path: "docs/multi.mdx",
        content_hash: "h",
        mongo_snapshot_id: "m",
        content: "GET /v1/items lists items.\nPOST /v1/items creates one.",
      },
    ];
    expect(findReferencingDocPages({ path: "/v1/items", method: "post" }, multi)).toHaveLength(1);
    expect(findReferencingDocPages({ path: "/v1/items", method: "get" }, multi)).toHaveLength(1);
    expect(findReferencingDocPages({ path: "/v1/items", method: "delete" }, multi)).toEqual([]);
  });

  it("returns nothing when no doc page mentions the path at all", () => {
    const matches = findReferencingDocPages({ path: "/v1/webhooks", method: "get" }, docs);
    expect(matches).toEqual([]);
  });
});

describe("needsSemanticCheck", () => {
  it("returns true when the doc page has never been verified", () => {
    const endpoint = { updated_at: "2026-01-01T00:00:00Z" };
    const doc = { last_verified_at: null, updated_at: "2025-01-01T00:00:00Z" };
    expect(needsSemanticCheck(endpoint, doc)).toBe(true);
  });

  it("returns true when the endpoint changed after the doc was last verified", () => {
    const endpoint = { updated_at: "2026-06-01T00:00:00Z" };
    const doc = { last_verified_at: "2026-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z" };
    expect(needsSemanticCheck(endpoint, doc)).toBe(true);
  });

  it("returns true when the doc changed after it was last verified", () => {
    const endpoint = { updated_at: "2025-01-01T00:00:00Z" };
    const doc = { last_verified_at: "2026-01-01T00:00:00Z", updated_at: "2026-06-01T00:00:00Z" };
    expect(needsSemanticCheck(endpoint, doc)).toBe(true);
  });

  it("returns false when nothing changed since the doc was last verified", () => {
    const endpoint = { updated_at: "2025-01-01T00:00:00Z" };
    const doc = { last_verified_at: "2026-01-01T00:00:00Z", updated_at: "2025-06-01T00:00:00Z" };
    expect(needsSemanticCheck(endpoint, doc)).toBe(false);
  });
});

describe("docPagesToMarkVerified", () => {
  const tally = (clean: number, drifted: number): DocVerdictTally => ({ clean, drifted });

  it("verifies a page whose every pairing came back clean", () => {
    const verdicts = new Map([["doc-a", tally(3, 0)]]);
    expect(docPagesToMarkVerified(verdicts)).toEqual(["doc-a"]);
  });

  it("does NOT verify a page with even one drifted pairing", () => {
    // The bug this rule exists for: docs/api.mdx documents two
    // endpoints, one accurate and one wrong. Stamping it off the
    // accurate one makes needsSemanticCheck() skip the wrong one
    // forever, so the real drift is never re-examined.
    const verdicts = new Map([["doc-a", tally(1, 1)]]);
    expect(docPagesToMarkVerified(verdicts)).toEqual([]);
  });

  it("does NOT verify a page that produced no clean verdicts at all", () => {
    // Every check skipped, or the LLM was unreachable and returned no
    // verdict. Nothing was proven, so nothing gets stamped — otherwise
    // an Ollama outage would silently mark the whole repo accurate.
    const verdicts = new Map([["doc-a", tally(0, 0)]]);
    expect(docPagesToMarkVerified(verdicts)).toEqual([]);
  });

  it("judges each page independently", () => {
    const verdicts = new Map([
      ["doc-clean", tally(2, 0)],
      ["doc-drifted", tally(5, 1)],
      ["doc-untested", tally(0, 0)],
      ["doc-also-clean", tally(1, 0)],
    ]);
    expect(docPagesToMarkVerified(verdicts).sort()).toEqual(["doc-also-clean", "doc-clean"]);
  });

  it("returns nothing when no semantic checks ran", () => {
    expect(docPagesToMarkVerified(new Map())).toEqual([]);
  });
});
