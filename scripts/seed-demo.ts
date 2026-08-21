/**
 * Seeds a complete, self-contained demo tenant so the whole product can
 * be exercised WITHOUT a GitHub App installed.
 *
 * The point isn't fake data for its own sake — it's that repos normally
 * arrive via webhooks, so with no GitHub App every endpoint correctly
 * returns an empty list and there's nothing to look at. This creates the
 * inputs a real scan would have produced, then runs the *real* pipeline
 * over them:
 *
 *   1. a user + API key (printed once, for the REST API and MCP server)
 *   2. an installation owned by that user  <- the link every scoped query joins through
 *   3. a repo, its OpenAPI spec parsed by the real parseOpenApiSpec()
 *   4. two doc pages stored as real Mongo snapshots, embedded via Ollama
 *   5. runDriftCheck() — the actual Phase 2 worker logic — to GENERATE
 *      the drift events rather than fabricating them
 *
 * The fixture is deliberately rigged to produce both kinds of drift:
 *   - POST /v1/widgets exists in the spec but no doc mentions it
 *     -> structural "Undocumented endpoint" (no LLM needed)
 *   - the docs for GET /v1/widgets/{id} contradict the spec
 *     -> semantic mismatch, if an LLM provider is configured
 *
 * Usage: npm run seed:demo        (requires Postgres + Mongo running)
 */
import { pgPool } from "../src/db/postgres.js";
import { connectMongo, closeMongo } from "../src/db/mongo.js";
import { env } from "../src/config/env.js";
import { sha256 } from "../src/lib/hash.js";
import { upsertUser } from "../src/repositories/users.js";
import { createApiKey } from "../src/repositories/apiKeys.js";
import { upsertInstallation } from "../src/repositories/installations.js";
import { upsertRepo, markScanned } from "../src/repositories/repos.js";
import { upsertEndpoint } from "../src/repositories/endpoints.js";
import { upsertDocPage, updateDocPageEmbedding } from "../src/repositories/docPages.js";
import { listDriftEventsForRepo } from "../src/repositories/driftEvents.js";
import { storeDocSnapshot, storeOpenApiSnapshot } from "../src/services/snapshots.js";
import { parseOpenApiSpec } from "../src/services/openapiParser.js";
import { embedText } from "../src/services/embeddings.js";
import { runDriftCheck } from "../src/services/driftDetection.js";
import yaml from "js-yaml";
import { fileURLToPath } from "node:url";

const DEMO_USERNAME = "demo";
const DEMO_GITHUB_ID = 424_242;
const DEMO_INSTALLATION_ID = 424_243;
const DEMO_REPO_GITHUB_ID = 424_244;
const OWNER = "acme";
const REPO = "widgets-api";
const COMMIT = "demoseed0000000000000000000000000000000";

const OPENAPI_SPEC = `
openapi: 3.0.0
info:
  title: Widgets API
  version: "1.0.0"
paths:
  /v1/widgets:
    get:
      summary: List widgets
      parameters:
        - name: limit
          in: query
          schema: { type: integer, default: 20 }
      responses:
        "200": { description: A page of widgets }
    post:
      summary: Create a widget
      responses:
        "201": { description: The created widget }
  /v1/widgets/{id}:
    get:
      summary: Get one widget
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string, format: uuid }
      responses:
        "200": { description: The widget }
        "404": { description: Not found }
`.trim();

/** Accurate: matches the spec. Should come back clean. */
const DOC_WIDGETS_LIST = `
# Listing widgets

\`GET /v1/widgets\` returns a page of widgets for the authenticated
account. Use the \`limit\` query parameter to control page size; it
defaults to 20.
`.trim();

/**
 * Deliberately wrong: the spec says \`id\` is a UUID path param and that
 * a missing widget is a 404. This doc claims a numeric id and a 200 with
 * a null body — the kind of drift that only a semantic check catches,
 * since the endpoint IS documented.
 */
const DOC_WIDGET_DETAIL = `
# Fetching a single widget

\`GET /v1/widgets/{id}\` looks up one widget by its numeric integer id.
If no widget matches, the endpoint returns \`200 OK\` with a null body
rather than an error status.
`.trim();

// Note: nothing documents POST /v1/widgets -> structural drift.

export async function seedDemo(): Promise<void> {
  console.log("[seed] seeding demo tenant...\n");

  // --- 1. user + API key ---
  const user = await upsertUser({ githubId: DEMO_GITHUB_ID, username: DEMO_USERNAME });
  const { plaintext: apiKey } = await createApiKey(user.id, `demo key ${new Date().toISOString()}`);

  // --- 2. installation, OWNED by that user ---
  // Normally set from the installation webhook's `sender`; this is the
  // link that makes the repo visible to scoped queries at all.
  const installation = await upsertInstallation({
    githubInstallationId: DEMO_INSTALLATION_ID,
    accountLogin: OWNER,
    accountType: "Organization",
    installedByUserId: user.id,
  });

  // --- 3. repo + endpoints, via the real OpenAPI parser ---
  const repo = await upsertRepo({
    installationId: installation.id,
    githubRepoId: DEMO_REPO_GITHUB_ID,
    owner: OWNER,
    name: REPO,
    defaultBranch: "main",
  });

  const specSnapshotId = await storeOpenApiSnapshot({
    repoId: repo.id,
    commitSha: COMMIT,
    spec: yaml.load(OPENAPI_SPEC),
  });

  const endpoints = parseOpenApiSpec(OPENAPI_SPEC);
  for (const endpoint of endpoints) {
    await upsertEndpoint({
      repoId: repo.id,
      method: endpoint.method,
      path: endpoint.path,
      specHash: endpoint.specHash,
      mongoSnapshotId: specSnapshotId,
      commitSha: COMMIT,
    });
  }
  console.log(`[seed] parsed ${endpoints.length} endpoints from the demo OpenAPI spec`);

  // --- 4. doc pages: real Mongo snapshots + real embeddings ---
  const docs = [
    { path: "docs/widgets-list.mdx", content: DOC_WIDGETS_LIST },
    { path: "docs/widget-detail.mdx", content: DOC_WIDGET_DETAIL },
  ];

  let embedded = 0;
  for (const doc of docs) {
    const contentHash = sha256(doc.content);
    const snapshotId = await storeDocSnapshot({
      repoId: repo.id,
      filePath: doc.path,
      commitSha: COMMIT,
      content: doc.content,
      contentHash,
    });
    const { id } = await upsertDocPage({
      repoId: repo.id,
      filePath: doc.path,
      contentHash,
      mongoSnapshotId: snapshotId,
      commitSha: COMMIT,
    });

    const embedding = await embedText(doc.content);
    if (embedding) {
      await updateDocPageEmbedding(id, embedding);
      embedded++;
    }
  }
  await markScanned(repo.id, COMMIT);
  console.log(
    `[seed] stored ${docs.length} doc pages` +
      (embedded === docs.length
        ? ` (all embedded via Ollama — search_docs will work)`
        : ` (${embedded}/${docs.length} embedded; start Ollama and re-run to enable search_docs)`)
  );

  // --- 5. run the REAL drift detection over the seeded state ---
  console.log(`[seed] running the real drift check (LLM_PROVIDER=${env.LLM_PROVIDER})...`);
  await runDriftCheck({ repoId: repo.id, commitSha: COMMIT });

  const events = await listDriftEventsForRepo(repo.id, "open");
  console.log(`[seed] drift check produced ${events.length} open drift event(s):`);
  for (const e of events) {
    console.log(`         [${e.severity}] ${e.summary}`);
  }

  // --- what to do with it ---
  console.log(`
────────────────────────────────────────────────────────────
Demo tenant ready.

  user:  ${DEMO_USERNAME} (${user.id})
  repo:  ${OWNER}/${REPO} (${repo.id})

API key — shown once, save it now:

  ${apiKey}

Try it (in another terminal, with \`npm run dev\` running):

  export DG_KEY=${apiKey}

  curl -s localhost:${env.PORT}/api/repos -H "Authorization: Bearer ${"$"}DG_KEY" | jq
  curl -s "localhost:${env.PORT}/api/drift-events?repoId=${repo.id}&status=open" \\
    -H "Authorization: Bearer ${"$"}DG_KEY" | jq

And the MCP server (with \`npm run mcp:dev\` running):

  curl -s localhost:${env.MCP_PORT}/mcp \\
    -H "Content-Type: application/json" \\
    -H "Accept: application/json, text/event-stream" \\
    -H "Authorization: Bearer ${"$"}DG_KEY" \\
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_current_docs","arguments":{"owner":"${OWNER}","repo":"${REPO}"}}}'

Drop the Authorization header from either and you should get a 401.
────────────────────────────────────────────────────────────
`);
}

// Same entrypoint guard as src/index.ts and src/mcp/server.ts: exporting
// seedDemo() lets it be driven from a test with Mongo stubbed, without
// importing this module also kicking off a real seed as a side effect.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Doc content lives in Mongo, so connect before seeding rather than
  // letting getMongo() throw partway through with half the fixture written.
  connectMongo()
    .then(seedDemo)
    .catch((err) => {
      console.error("[seed] FAILED:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await pgPool.end().catch(() => {});
      await closeMongo().catch(() => {});
    });
}
