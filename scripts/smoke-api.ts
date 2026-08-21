/**
 * Exercises the real REST API (Phase 4) end-to-end against a real
 * Postgres — same spirit as smoke-repositories.ts and smoke-mcp.ts, but
 * for the HTTP layer: auth middleware, route handlers, and status-code/
 * response-shape contracts, all driven through actual `buildApp()`
 * (the exact Express app `npm run dev` runs) via supertest, with zero
 * mocking. Doesn't need Mongo or a listening port — buildApp() doesn't
 * touch either, unlike main() in src/index.ts.
 *
 * Usage: npm run smoke:api   (requires DATABASE_URL to point at a real,
 * migrated Postgres)
 */
import request from "supertest";
import { buildApp } from "../src/index.js";
import { pgPool } from "../src/db/postgres.js";
import { upsertUser } from "../src/repositories/users.js";
import { createApiKey } from "../src/repositories/apiKeys.js";
import { upsertInstallation } from "../src/repositories/installations.js";
import { upsertRepo } from "../src/repositories/repos.js";
import { createDriftEvent } from "../src/repositories/driftEvents.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function main() {
  const suffix = Date.now() % 1_000_000;
  console.log(`[smoke-api] using fixture suffix ${suffix}`);
  const app = buildApp();

  // --- fixtures, straight through the real repository layer ---
  const user = await upsertUser({ githubId: 600_000_000 + suffix, username: `smoke-api-user-${suffix}` });
  const { plaintext: apiKey } = await createApiKey(user.id, "smoke test key");
  const AUTH = `Bearer ${apiKey}`;

  const installation = await upsertInstallation({
    githubInstallationId: 500_000_000 + suffix,
    accountLogin: "smoke-api-org",
    accountType: "Organization",
    installedByUserId: user.id,
  });
  const repo = await upsertRepo({
    installationId: installation.id,
    githubRepoId: 400_000_000 + suffix,
    owner: "smoke-api-org",
    name: `smoke-api-repo-${suffix}`,
    defaultBranch: "main",
  });
  const driftEvent = await createDriftEvent({
    repoId: repo.id,
    endpointId: null,
    docPageId: null,
    severity: "minor",
    summary: "Undocumented endpoint: GET /v1/widgets has no matching documentation page.",
    commitSha: "sha-1",
  });

  // --- auth ---
  const unauthed = await request(app).get("/api/repos");
  assert(unauthed.status === 401, `expected 401 with no auth header, got ${unauthed.status}`);
  assert(unauthed.body.error === "missing_api_key", `unexpected error code: ${unauthed.body.error}`);

  const badKey = await request(app).get("/api/repos").set("Authorization", "Bearer dg_live_totally-made-up");
  assert(badKey.status === 401 && badKey.body.error === "invalid_api_key", "bad key should 401 as invalid_api_key");

  // RFC 7235 says the scheme token is case-insensitive; some clients and
  // proxies send lowercase. This used to 401 a perfectly valid key.
  const lowercaseScheme = await request(app).get("/api/repos").set("Authorization", `bearer ${apiKey}`);
  assert(lowercaseScheme.status === 200, `lowercase "bearer" should be accepted, got ${lowercaseScheme.status}`);
  console.log("[smoke-api] auth: rejects missing/invalid keys, accepts case-insensitive scheme ✓");

  // --- repos ---
  const listRes = await request(app).get("/api/repos").set("Authorization", AUTH);
  assert(listRes.status === 200, `GET /api/repos expected 200, got ${listRes.status}`);
  assert(
    listRes.body.repos.some((r: { id: string }) => r.id === repo.id),
    "fixture repo should appear in the list"
  );
  console.log("[smoke-api] GET /api/repos ✓");

  const detailRes = await request(app).get(`/api/repos/${repo.id}`).set("Authorization", AUTH);
  assert(detailRes.status === 200, `GET /api/repos/:id expected 200, got ${detailRes.status}`);
  assert(detailRes.body.summary.openDriftEvents === 1, "should count the one open drift event just created");
  console.log("[smoke-api] GET /api/repos/:id (with real summary counts) ✓");

  const notFoundRes = await request(app)
    .get("/api/repos/00000000-0000-0000-0000-000000000000")
    .set("Authorization", AUTH);
  assert(notFoundRes.status === 404, "unknown repo id should 404");

  // A malformed id must not reach Postgres and blow up as 22P02 -> 500.
  const malformedRes = await request(app).get("/api/repos/not-a-uuid").set("Authorization", AUTH);
  assert(malformedRes.status === 404, `malformed uuid should 404, got ${malformedRes.status}`);
  assert(malformedRes.body.error === "not_found", `expected JSON not_found, got ${JSON.stringify(malformedRes.body)}`);

  // Unmatched routes must stay JSON, not Express's default HTML page.
  const unknownRouteRes = await request(app).get("/api/typo").set("Authorization", AUTH);
  assert(unknownRouteRes.status === 404, "unknown route should 404");
  assert(
    (unknownRouteRes.headers["content-type"] ?? "").includes("application/json"),
    `unknown route should return JSON, got ${unknownRouteRes.headers["content-type"]}`
  );
  console.log("[smoke-api] GET /api/repos/:id (404 for unknown/malformed id, JSON 404 for unknown route) ✓");

  // --- multi-tenancy: a second user must not see or touch user 1's data ---
  const otherUser = await upsertUser({
    githubId: 610_000_000 + suffix,
    username: `smoke-api-other-${suffix}`,
  });
  const { plaintext: otherKey } = await createApiKey(otherUser.id, "other user key");
  const OTHER_AUTH = `Bearer ${otherKey}`;

  const otherList = await request(app).get("/api/repos").set("Authorization", OTHER_AUTH);
  assert(
    !otherList.body.repos.some((r: { id: string }) => r.id === repo.id),
    "SECURITY: another user's key could see this repo in the list"
  );

  const otherDetail = await request(app).get(`/api/repos/${repo.id}`).set("Authorization", OTHER_AUTH);
  assert(otherDetail.status === 404, "SECURITY: another user's key could read this repo's detail");

  const otherDriftList = await request(app)
    .get(`/api/drift-events?repoId=${repo.id}`)
    .set("Authorization", OTHER_AUTH);
  assert(otherDriftList.status === 404, "SECURITY: another user's key could list this repo's drift events");

  const otherPatch = await request(app)
    .patch(`/api/drift-events/${driftEvent.id}`)
    .set("Authorization", OTHER_AUTH)
    .send({ status: "ignored" });
  assert(otherPatch.status === 404, "SECURITY: another user's key could mutate this repo's drift event");
  console.log("[smoke-api] multi-tenancy: other user is denied list/detail/drift-read/drift-write ✓");

  // --- drift events ---
  const missingRepoIdRes = await request(app).get("/api/drift-events").set("Authorization", AUTH);
  assert(missingRepoIdRes.status === 400, "missing repoId query param should 400");

  const driftListRes = await request(app)
    .get(`/api/drift-events?repoId=${repo.id}&status=open`)
    .set("Authorization", AUTH);
  assert(driftListRes.status === 200 && driftListRes.body.driftEvents.length === 1, "should list the one open event");
  console.log("[smoke-api] GET /api/drift-events (filtered by status) ✓");

  const patchRes = await request(app)
    .patch(`/api/drift-events/${driftEvent.id}`)
    .set("Authorization", AUTH)
    .send({ status: "resolved" });
  assert(patchRes.status === 200 && patchRes.body.driftEvent.status === "resolved", "status should update to resolved");

  const driftListAfterRes = await request(app)
    .get(`/api/drift-events?repoId=${repo.id}&status=open`)
    .set("Authorization", AUTH);
  assert(driftListAfterRes.body.driftEvents.length === 0, "resolved event should no longer show as open");
  console.log("[smoke-api] PATCH /api/drift-events/:id (persists a real status change) ✓");

  // --- api keys (self-service, using the key we just authenticated with) ---
  const createKeyRes = await request(app)
    .post("/api/api-keys")
    .set("Authorization", AUTH)
    .send({ name: "second key" });
  assert(createKeyRes.status === 201 && typeof createKeyRes.body.key === "string", "should create and return a plaintext key");
  const secondKeyId = createKeyRes.body.id;

  const listKeysRes = await request(app).get("/api/api-keys").set("Authorization", AUTH);
  assert(listKeysRes.status === 200, "listing keys should succeed");
  assert(
    !JSON.stringify(listKeysRes.body).includes(apiKey),
    "the listing response must never contain a raw plaintext/hash key"
  );
  console.log("[smoke-api] POST/GET /api/api-keys (create + never leaks secrets) ✓");

  // Self-lockout guard: you must not be able to revoke the key you are
  // currently authenticating with, or a single-key user bricks themselves.
  const selfRevoke = await request(app).delete(`/api/api-keys/${createKeyRes.body.id}`).set("Authorization", createKeyRes.body.key ? `Bearer ${createKeyRes.body.key}` : AUTH);
  assert(selfRevoke.status === 409, `revoking your own active key should 409, got ${selfRevoke.status}`);
  console.log("[smoke-api] DELETE /api/api-keys/:id refuses to revoke the active key ✓");

  const revokeRes = await request(app).delete(`/api/api-keys/${secondKeyId}`).set("Authorization", AUTH);
  assert(revokeRes.status === 204, "revoking your own key should succeed");

  const revokeAgainRes = await request(app).delete(`/api/api-keys/${secondKeyId}`).set("Authorization", AUTH);
  assert(revokeAgainRes.status === 404, "revoking an already-revoked key should 404, not silently succeed");
  console.log("[smoke-api] DELETE /api/api-keys/:id (revoke + idempotency check) ✓");

  console.log("\n[smoke-api] ALL CHECKS PASSED");
}

main()
  .catch((err) => {
    console.error("[smoke-api] FAILED:", err);
    process.exitCode = 1;
  })
  // See scripts/link-installation.ts: ending the pool only on success
  // means a failing run hangs rather than exiting non-zero.
  .finally(() => pgPool.end());
