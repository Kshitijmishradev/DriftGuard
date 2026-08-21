/**
 * End-to-end test of the actual MCP server — the one gap none of the
 * other verification (typecheck/lint/unit tests/smoke:db) can close,
 * because it requires a real Postgres, a real MongoDB, and ideally a
 * real Ollama daemon all running together.
 *
 * What this does, that nothing else does:
 *   1. Seeds a fixture repo/endpoint/doc-page/drift-event through the
 *      real repository layer (same as smoke-repositories.ts).
 *   2. Computes a REAL embedding via Ollama (not mocked, not fabricated)
 *      and stores it — skips gracefully with a warning if Ollama isn't
 *      reachable, same as production would.
 *   3. Spawns the actual `src/mcp/server.ts` process — the same file
 *      `npm run mcp:dev` runs — as a child process.
 *   4. Connects to it with the real `@modelcontextprotocol/sdk` Client
 *      over StreamableHTTP (the same transport a real AI agent would
 *      use), and drives all three tools: tools/list, then
 *      get_current_docs, search_docs, and report_doc_issue (twice, to
 *      verify the dedup).
 *
 * Requires: local Postgres + MongoDB + Redis running and migrated
 * (`npm run migrate`), matching your .env. Ollama is optional — the
 * script degrades the same way the app does if it's not running.
 *
 * Usage: npm run smoke:mcp
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { env } from "../src/config/env.js";
import { pgPool } from "../src/db/postgres.js";
import { connectMongo, closeMongo } from "../src/db/mongo.js";
import { upsertInstallation } from "../src/repositories/installations.js";
import { upsertUser } from "../src/repositories/users.js";
import { createApiKey } from "../src/repositories/apiKeys.js";
import { upsertRepo } from "../src/repositories/repos.js";
import { upsertEndpoint } from "../src/repositories/endpoints.js";
import { upsertDocPage, updateDocPageEmbedding } from "../src/repositories/docPages.js";
import { createDriftEvent } from "../src/repositories/driftEvents.js";
import { storeDocSnapshot } from "../src/services/snapshots.js";
import { embedText } from "../src/services/embeddings.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

/**
 * `callTool` returns a union: the modern `{content: [...]}` shape or the
 * legacy `{toolResult}` compatibility shape. Narrowing here rather than
 * casting means a server that ever returned the legacy shape would fail
 * this smoke test loudly instead of throwing an opaque undefined error.
 */
function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  assert(Array.isArray(content), "tool result had no `content` array (legacy toolResult shape?)");
  const block = content.find((c) => c.type === "text");
  assert(block?.text, "expected a text content block in tool result");
  return block.text;
}

// stdio is ["ignore","pipe","pipe"], so stdin is null and stdout/stderr
// are Readable — ChildProcessWithoutNullStreams would be a lie here.
type PipedChild = ChildProcessByStdio<null, Readable, Readable>;

async function waitForServerReady(child: PipedChild, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for MCP server to start")), timeoutMs);
    const onData = (chunk: Buffer) => {
      const line = chunk.toString();
      process.stdout.write(`[mcp-server] ${line}`);
      if (line.includes("listening on port")) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(`[mcp-server] ${chunk.toString()}`));
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`MCP server exited early (code ${code}) before becoming ready`));
    });
  });
}

async function main() {
  const suffix = Date.now() % 1_000_000;
  console.log(`[smoke-mcp] using fixture suffix ${suffix}`);

  // --- 1. Seed fixture data through the real repository layer ---
  // The MCP server requires an API key and scopes every tool to that
  // key's user, so the fixture installation must be *owned* by the user
  // whose key we authenticate with — exactly the chain a real GitHub
  // App install creates via the webhook's `sender`.
  const user = await upsertUser({
    githubId: 300_000_000 + suffix,
    username: `smoke-mcp-user-${suffix}`,
  });
  const { plaintext: apiKey } = await createApiKey(user.id, "smoke-mcp key");

  const installation = await upsertInstallation({
    githubInstallationId: 800_000_000 + suffix,
    accountLogin: "smoke-mcp-org",
    accountType: "Organization",
    installedByUserId: user.id,
  });

  const owner = "smoke-mcp-org";
  const name = `smoke-mcp-repo-${suffix}`;
  const repo = await upsertRepo({
    installationId: installation.id,
    githubRepoId: 700_000_000 + suffix,
    owner,
    name,
    defaultBranch: "main",
  });
  console.log(`[smoke-mcp] fixture repo: ${owner}/${name} (${repo.id})`);

  await upsertEndpoint({
    repoId: repo.id,
    method: "get",
    path: "/v1/widgets",
    specHash: "spec-hash-1",
    mongoSnapshotId: "000000000000000000000000", // not read by these tools; placeholder is fine
    commitSha: "sha-1",
  });

  const docContent =
    "# Widgets API\n\nGET /v1/widgets returns a paginated list of all widgets " +
    "belonging to the authenticated account, including their id, name, and status.";
  const mongoSnapshotId = await storeDocSnapshot({
    repoId: repo.id,
    filePath: "docs/widgets.mdx",
    commitSha: "sha-1",
    content: docContent,
    contentHash: "content-hash-1",
  });
  const { id: docPageId } = await upsertDocPage({
    repoId: repo.id,
    filePath: "docs/widgets.mdx",
    contentHash: "content-hash-1",
    mongoSnapshotId,
    commitSha: "sha-1",
  });

  // A pre-existing open drift event, to prove get_current_docs surfaces it.
  await createDriftEvent({
    repoId: repo.id,
    endpointId: null,
    docPageId,
    severity: "minor",
    summary: "Documentation mismatch: doc doesn't mention the `status` filter query param.",
    commitSha: "sha-1",
  });

  // --- 2. Real embedding via Ollama (skips gracefully if unreachable) ---
  const embedding = await embedText(docContent);
  let embeddingAvailable = false;
  if (embedding) {
    await updateDocPageEmbedding(docPageId, embedding);
    embeddingAvailable = true;
    console.log(`[smoke-mcp] real Ollama embedding stored (${embedding.length} dims) ✓`);
  } else {
    console.warn(
      "[smoke-mcp] Ollama unreachable or embedding failed — search_docs will be exercised but not asserted on ranking"
    );
  }

  // --- 3. Spawn the real MCP server process ---
  console.log(`[smoke-mcp] starting MCP server on port ${env.MCP_PORT}...`);
  const child = spawn("npx", ["tsx", "src/mcp/server.ts"], {
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitForServerReady(child);
  console.log("[smoke-mcp] MCP server is up ✓");

  // --- 4a. An unauthenticated client must be rejected outright ---
  // This is the regression guard for the hole Phase 4.1 closed: the MCP
  // server previously served every tool to anyone who could reach the
  // port, including the report_doc_issue *write*.
  const anonClient = new Client({ name: "driftguard-smoke-anon", version: "0.1.0" });
  const anonTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.MCP_PORT}/mcp`));
  let anonRejected = false;
  try {
    await anonClient.connect(anonTransport);
    await anonClient.listTools();
  } catch {
    anonRejected = true;
  } finally {
    await anonClient.close().catch(() => {});
  }
  assert(anonRejected, "SECURITY: MCP server accepted a request with no API key");
  console.log("[smoke-mcp] rejects unauthenticated clients ✓");

  // --- 4b. Drive it with an authenticated client over StreamableHTTP ---
  const client = new Client({ name: "driftguard-smoke-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.MCP_PORT}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
  });

  try {
    await client.connect(transport);
    console.log("[smoke-mcp] MCP client connected (handshake complete) ✓");

    const { tools } = await client.listTools();
    const toolNames = tools.map((t) => t.name).sort();
    assert(
      JSON.stringify(toolNames) === JSON.stringify(["get_current_docs", "report_doc_issue", "search_docs"]),
      `expected exactly 3 tools, got: ${toolNames.join(", ")}`
    );
    console.log(`[smoke-mcp] tools/list: ${toolNames.join(", ")} ✓`);

    // get_current_docs — list mode
    const listResult = await client.callTool({ name: "get_current_docs", arguments: { owner, repo: name } });
    const listText = firstText(listResult);
    assert(listText.includes("docs/widgets.mdx"), "list mode should mention docs/widgets.mdx");
    console.log("[smoke-mcp] get_current_docs (list mode) ✓");

    // get_current_docs — single page mode, should include content + the open drift warning
    const pageResult = await client.callTool({
      name: "get_current_docs",
      arguments: { owner, repo: name, path: "docs/widgets.mdx" },
    });
    const pageText = firstText(pageResult);
    assert(pageText.includes("Widgets API"), "page mode should return the real doc content");
    assert(pageText.includes("status` filter"), "page mode should surface the open drift warning");
    console.log("[smoke-mcp] get_current_docs (page mode + drift warning) ✓");

    // search_docs
    const searchResult = await client.callTool({
      name: "search_docs",
      arguments: { owner, repo: name, query: "how do I list widgets", limit: 3 },
    });
    const searchText = firstText(searchResult);
    if (embeddingAvailable) {
      assert(searchText.includes("docs/widgets.mdx"), "search_docs should find the widgets doc by meaning");
      console.log("[smoke-mcp] search_docs (real Ollama round-trip) ✓");
    } else {
      console.log(`[smoke-mcp] search_docs ran without crashing (Ollama unavailable): "${searchText.slice(0, 80)}..."`);
    }

    // report_doc_issue — first call creates, second call should dedup
    const reportResult1 = await client.callTool({
      name: "report_doc_issue",
      arguments: { owner, repo: name, path: "docs/widgets.mdx", issue: "The response is actually paginated with cursors, not offsets." },
    });
    assert(firstText(reportResult1).startsWith("Reported."), "first report should succeed");

    const reportResult2 = await client.callTool({
      name: "report_doc_issue",
      arguments: { owner, repo: name, path: "docs/widgets.mdx", issue: "Different wording, same page." },
    });
    assert(firstText(reportResult2).includes("already open"), "second report on the same page should be deduped");
    console.log("[smoke-mcp] report_doc_issue (create + dedup) ✓");

    // Error path: unknown repo
    const unknownRepoResult = await client.callTool({
      name: "get_current_docs",
      arguments: { owner: "nope", repo: "does-not-exist" },
    });
    assert(unknownRepoResult.isError === true, "unknown repo should come back as isError");
    console.log("[smoke-mcp] error path (unknown repo) ✓");

    // Cross-tenant isolation: a DIFFERENT user's key must not see this
    // repo, even though owner/name are public strings they could guess.
    const otherUser = await upsertUser({
      githubId: 310_000_000 + suffix,
      username: `smoke-mcp-other-${suffix}`,
    });
    const { plaintext: otherKey } = await createApiKey(otherUser.id, "smoke-mcp other key");
    const otherClient = new Client({ name: "driftguard-smoke-other", version: "0.1.0" });
    const otherTransport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${env.MCP_PORT}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${otherKey}` } } }
    );
    await otherClient.connect(otherTransport);
    const crossTenant = await otherClient.callTool({
      name: "get_current_docs",
      arguments: { owner, repo: name },
    });
    await otherClient.close().catch(() => {});
    assert(
      crossTenant.isError === true,
      "SECURITY: another user's key could read this repo's docs through MCP"
    );
    console.log("[smoke-mcp] cross-tenant isolation (other user's key is denied) ✓");
  } finally {
    await client.close().catch(() => {});
    child.kill("SIGTERM");
  }

  console.log("\n[smoke-mcp] ALL CHECKS PASSED");
}

connectMongo()
  .then(main)
  .catch((err) => {
    console.error("[smoke-mcp] FAILED:", err);
    process.exitCode = 1;
  })
  // Close on every path, not just success — `pg` and the Mongo driver
  // both keep sockets referenced, so cleaning up only on success turns
  // a failing smoke test into a hung CI job instead of a failed one.
  .finally(async () => {
    await pgPool.end().catch(() => {});
    await closeMongo().catch(() => {});
  });
