/**
 * Exercises the Postgres repository layer against a real database —
 * catches SQL/column-name mistakes that typecheck + unit tests can't,
 * without needing a real GitHub webhook or Mongo running.
 *
 * Usage: npm run smoke:db   (requires DATABASE_URL to point at a real,
 * migrated Postgres — e.g. the local docker-compose instance)
 */
import { pgPool } from "../src/db/postgres.js";
import { upsertInstallation } from "../src/repositories/installations.js";
import { upsertRepo } from "../src/repositories/repos.js";
import { upsertEndpoint, markMissingEndpointsDeprecated, listEndpointsForRepo } from "../src/repositories/endpoints.js";
import {
  upsertDocPage,
  listDocPagesForRepo,
  markDocPageVerified,
  updateDocPageEmbedding,
  searchDocPagesByEmbedding,
} from "../src/repositories/docPages.js";
import { createDriftEvent, hasOpenDriftEvent, listDriftEventsForRepo } from "../src/repositories/driftEvents.js";
import { DRIFT_SUMMARY_PREFIXES } from "../src/services/docMatching.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function main() {
  const suffix = Date.now() % 1_000_000; // keep re-runs from colliding on unique constraints
  console.log(`[smoke] using fixture suffix ${suffix}`);

  const installation = await upsertInstallation({
    githubInstallationId: 900_000_000 + suffix,
    accountLogin: "smoke-test-org",
    accountType: "Organization",
  });
  console.log(`[smoke] installation upserted: ${installation.id}`);

  const repo = await upsertRepo({
    installationId: installation.id,
    githubRepoId: 800_000_000 + suffix,
    owner: "smoke-test-org",
    name: `smoke-test-repo-${suffix}`, // (owner, name) is UNIQUE — must vary per run, not just the numeric ids
    defaultBranch: "main",
  });
  console.log(`[smoke] repo upserted: ${repo.id}`);

  // --- endpoints: insert two, then simulate a re-scan where one disappears ---
  await upsertEndpoint({
    repoId: repo.id,
    method: "get",
    path: "/v1/users",
    specHash: "hash-a",
    mongoSnapshotId: "fake-mongo-id-1",
    commitSha: "sha-1",
  });
  await upsertEndpoint({
    repoId: repo.id,
    method: "post",
    path: "/v1/users",
    specHash: "hash-b",
    mongoSnapshotId: "fake-mongo-id-1",
    commitSha: "sha-1",
  });

  let endpoints = await listEndpointsForRepo(repo.id);
  assert(endpoints.length === 2, `expected 2 endpoints, got ${endpoints.length}`);
  console.log(`[smoke] endpoints after first scan: ${endpoints.length} ✓`);

  // Second "scan" only sees GET /v1/users at a new commit — POST should
  // get flagged deprecated instead of silently vanishing.
  await upsertEndpoint({
    repoId: repo.id,
    method: "get",
    path: "/v1/users",
    specHash: "hash-a",
    mongoSnapshotId: "fake-mongo-id-2",
    commitSha: "sha-2",
  });
  const deprecatedCount = await markMissingEndpointsDeprecated(repo.id, "sha-2");
  assert(deprecatedCount === 1, `expected 1 endpoint marked deprecated, got ${deprecatedCount}`);
  console.log(`[smoke] deprecated-on-disappearance logic: ${deprecatedCount} ✓`);

  endpoints = await listEndpointsForRepo(repo.id);
  assert(endpoints.length === 1, `expected 1 active endpoint after deprecation, got ${endpoints.length}`);
  console.log(`[smoke] active endpoints after deprecation: ${endpoints.length} ✓`);

  // --- doc pages: verify the "changed" return value actually reflects content changes ---
  const firstWrite = await upsertDocPage({
    repoId: repo.id,
    filePath: "docs/users.mdx",
    contentHash: "content-hash-1",
    mongoSnapshotId: "fake-mongo-id-3",
    commitSha: "sha-1",
  });
  assert(firstWrite.changed === true, "first write of a doc page should report changed=true");

  const sameContentWrite = await upsertDocPage({
    repoId: repo.id,
    filePath: "docs/users.mdx",
    contentHash: "content-hash-1", // identical hash
    mongoSnapshotId: "fake-mongo-id-3",
    commitSha: "sha-2",
  });
  assert(sameContentWrite.changed === false, "re-writing identical content should report changed=false");

  const changedContentWrite = await upsertDocPage({
    repoId: repo.id,
    filePath: "docs/users.mdx",
    contentHash: "content-hash-2",
    mongoSnapshotId: "fake-mongo-id-4",
    commitSha: "sha-3",
  });
  assert(changedContentWrite.changed === true, "writing new content should report changed=true");

  const docPages = await listDocPagesForRepo(repo.id);
  assert(docPages.length === 1, `expected 1 doc page row (upserted, not duplicated), got ${docPages.length}`);
  console.log(`[smoke] doc page change-detection: ✓`);

  // --- drift events: create one, verify dedup logic, verify doc-page verification stamp ---
  const activeEndpoint = endpoints[0]; // the surviving GET /v1/users from the deprecation test above

  const beforeCreate = await hasOpenDriftEvent(activeEndpoint.id, DRIFT_SUMMARY_PREFIXES.undocumented);
  assert(beforeCreate === false, "should have no open drift event before one is created");

  await createDriftEvent({
    repoId: repo.id,
    endpointId: activeEndpoint.id,
    docPageId: null,
    severity: "breaking",
    summary: `${DRIFT_SUMMARY_PREFIXES.undocumented} GET /v1/users has no matching documentation page.`,
    commitSha: "sha-3",
  });

  const afterCreate = await hasOpenDriftEvent(activeEndpoint.id, DRIFT_SUMMARY_PREFIXES.undocumented);
  assert(afterCreate === true, "should find the open drift event just created");
  console.log(`[smoke] drift event dedup check: ✓`);

  const events = await listDriftEventsForRepo(repo.id);
  assert(events.length === 1, `expected 1 drift event, got ${events.length}`);
  assert(events[0].status === "open", "new drift events should default to status=open");
  console.log(`[smoke] drift event creation: ✓`);

  const docPage = docPages[0];
  assert(docPage.last_verified_at == null, "doc page should start unverified");
  await markDocPageVerified(docPage.id);
  const [verifiedDocPage] = await listDocPagesForRepo(repo.id);
  assert(verifiedDocPage.last_verified_at != null, "markDocPageVerified should stamp last_verified_at");
  console.log(`[smoke] doc page verification stamp: ✓`);

  // --- pgvector: store fabricated 768-dim embeddings, verify nearest-neighbor ranking ---
  // Doesn't need Ollama running — the point here is proving the SQL/toSql
  // round-trip and the `<=>` ordering, not the embedding model itself.
  const EMBED_DIM = 768;
  const closeToQuery = Array.from({ length: EMBED_DIM }, (_, i) => (i === 0 ? 1 : 0));
  const farFromQuery = Array.from({ length: EMBED_DIM }, (_, i) => (i === EMBED_DIM - 1 ? 1 : 0));

  await updateDocPageEmbedding(docPage.id, closeToQuery);

  const secondPageWrite = await upsertDocPage({
    repoId: repo.id,
    filePath: "docs/billing.mdx",
    contentHash: "content-hash-billing-1",
    mongoSnapshotId: "fake-mongo-id-5",
    commitSha: "sha-3",
  });
  await updateDocPageEmbedding(secondPageWrite.id, farFromQuery);

  const searchResults = await searchDocPagesByEmbedding(repo.id, closeToQuery, 5);
  assert(searchResults.length === 2, `expected 2 embedded doc pages, got ${searchResults.length}`);
  assert(
    searchResults[0].file_path === "docs/users.mdx",
    `expected closest match to be docs/users.mdx, got ${searchResults[0].file_path}`
  );
  assert(
    searchResults[0].distance < searchResults[1].distance,
    "closer vector should rank first (smaller cosine distance)"
  );
  console.log(`[smoke] pgvector similarity search: ✓ (top match distance=${searchResults[0].distance.toFixed(4)})`);

  console.log("\n[smoke] ALL CHECKS PASSED");
  await pgPool.end();
}

main().catch((err) => {
  console.error("[smoke] FAILED:", err);
  process.exitCode = 1;
});
