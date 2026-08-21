import type { Octokit } from "@octokit/core";
import yaml from "js-yaml";
import { sha256 } from "../lib/hash.js";
import { parseOpenApiSpec, type ParsedEndpoint } from "./openapiParser.js";
import { getFileContent, getBlobContent, listTreeFiles, parseDocsGlob } from "./githubContent.js";
import { storeDocSnapshot, storeOpenApiSnapshot } from "./snapshots.js";
import type { RepoRow } from "../repositories/repos.js";
import { setOpenApiSpecPath, markScanned } from "../repositories/repos.js";
import { upsertEndpoint, markMissingEndpointsDeprecated } from "../repositories/endpoints.js";
import { upsertDocPage, updateDocPageEmbedding, getDocPageByPath } from "../repositories/docPages.js";
import { enqueueDriftCheck } from "../jobs/queue.js";
import { embedText } from "./embeddings.js";
import { counter, elapsed, truncate } from "../lib/progress.js";

/** Common locations to probe for an OpenAPI spec when a repo hasn't told us where it is. */
const OPENAPI_SPEC_CANDIDATES = [
  "openapi.yaml",
  "openapi.yml",
  "openapi.json",
  "swagger.yaml",
  "swagger.yml",
  ".github/openapi.yaml",
  "api/openapi.yaml",
  "docs/openapi.yaml",
];

/**
 * The core ingestion pipeline: given a repo and a commit, pull the
 * current OpenAPI spec and doc pages, diff them against what we last
 * saw, persist the results, and hand off to the drift-check queue.
 *
 * This is intentionally the *only* place that talks to both GitHub and
 * both databases for a single scan — everything upstream (webhook
 * handlers) just figures out "should we scan, and at what commit".
 */
export async function scanRepoAtCommit(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  commitSha: string
): Promise<void> {
  const specPath = await resolveOpenApiSpecPath(octokit, repo, commitSha);

  if (specPath) {
    await scanOpenApiSpec(octokit, repo, specPath, commitSha);
  } else {
    console.warn(`[scan] ${repo.owner}/${repo.name}: no OpenAPI spec found, skipping endpoint scan`);
  }

  await scanDocPages(octokit, repo, commitSha);

  await markScanned(repo.id, commitSha);
  await enqueueDriftCheck({ repoId: repo.id, commitSha });
}

/** Everything a PR's head commit says, held in memory and written nowhere. */
export interface PreviewScan {
  specPath: string | null;
  spec: unknown | null;
  endpoints: ParsedEndpoint[];
  docPages: Array<{ filePath: string; content: string }>;
}

/**
 * Reads a commit WITHOUT persisting any of it.
 *
 * PR scans used to call scanRepoAtCommit() with the pull request's head
 * SHA, which was quietly destructive: there is exactly one `doc_pages`
 * row per file path and one `api_endpoints` row per method+path, none of
 * them branch-aware. So an open PR that edited a doc page replaced the
 * default branch's copy — `get_current_docs` began serving unmerged text
 * as the repo's current documentation — while
 * markMissingEndpointsDeprecated() flagged every endpoint absent from
 * the PR branch, dropping them out of all later drift checks, and
 * markScanned() left `last_scanned_sha` pointing at a commit that isn't
 * on the default branch. Closing the PR reverted none of it.
 *
 * A preview therefore reads and returns; the caller decides what to do
 * with the findings. Nothing here touches Postgres or Mongo.
 */
export async function previewScanAtCommit(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  commitSha: string
): Promise<PreviewScan> {
  const startedAt = Date.now();
  const specPath = repo.openapi_spec_path ?? (await probeForSpecPath(octokit, repo, commitSha));

  let spec: unknown = null;
  let endpoints: ParsedEndpoint[] = [];

  if (specPath) {
    const file = await getFileContent(octokit, repo.owner, repo.name, specPath, commitSha);
    if (file) {
      try {
        spec = yaml.load(file.content);
        endpoints = parseOpenApiSpec(file.content);
      } catch (err) {
        console.warn(`[scan:preview] ${repo.owner}/${repo.name}: unparseable spec at ${specPath}:`, err);
      }
    }
  }

  const { prefix, extensions } = parseDocsGlob(repo.docs_glob);
  const tree = await listTreeFiles(octokit, repo.owner, repo.name, commitSha);
  const docFiles = tree.filter(
    (entry) => entry.path.startsWith(prefix) && extensions.some((ext) => entry.path.endsWith(ext))
  );

  console.log(
    `[scan:preview] ${repo.owner}/${repo.name}@${commitSha.slice(0, 7)} — ` +
      `spec ${specPath ?? "not found"}, ${endpoints.length} endpoint(s), ${docFiles.length} doc file(s)`
  );

  const docPages = [];
  for (const [index, file] of docFiles.entries()) {
    const fetchedAt = Date.now();
    const content = await getBlobContent(octokit, repo.owner, repo.name, file.sha);
    docPages.push({ filePath: file.path, content });
    console.log(
      `[scan:preview] ${counter(index + 1, docFiles.length)}  ${truncate(file.path)}  ` +
        `${(content.length / 1024).toFixed(1)}kb  ${elapsed(fetchedAt)}`
    );
  }

  console.log(
    `[scan:preview] read in ${elapsed(startedAt)} — nothing persisted (preview scans never write)`
  );

  return { specPath, spec, endpoints, docPages };
}

async function resolveOpenApiSpecPath(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  commitSha: string
): Promise<string | null> {
  if (repo.openapi_spec_path) return repo.openapi_spec_path;

  const found = await probeForSpecPath(octokit, repo, commitSha);
  if (found) await setOpenApiSpecPath(repo.id, found);
  return found;
}

/**
 * The same search, minus the write. Preview scans must not record a spec
 * path discovered on a PR branch as the repo's canonical one — the PR
 * may never merge.
 */
async function probeForSpecPath(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  commitSha: string
): Promise<string | null> {
  for (const candidate of OPENAPI_SPEC_CANDIDATES) {
    const file = await getFileContent(octokit, repo.owner, repo.name, candidate, commitSha);
    if (file) return candidate;
  }
  return null;
}

async function scanOpenApiSpec(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  specPath: string,
  commitSha: string
): Promise<void> {
  const file = await getFileContent(octokit, repo.owner, repo.name, specPath, commitSha);
  if (!file) {
    console.warn(`[scan] ${repo.owner}/${repo.name}: configured spec path ${specPath} not found at ${commitSha}`);
    return;
  }

  let doc: unknown;
  let endpoints: ReturnType<typeof parseOpenApiSpec>;
  try {
    doc = yaml.load(file.content);
    endpoints = parseOpenApiSpec(file.content);
  } catch (err) {
    console.warn(`[scan] ${repo.owner}/${repo.name}: failed to parse OpenAPI spec at ${specPath}:`, err);
    return;
  }
  const mongoSnapshotId = await storeOpenApiSnapshot({
    repoId: repo.id,
    commitSha,
    spec: doc,
  });

  for (const endpoint of endpoints) {
    await upsertEndpoint({
      repoId: repo.id,
      method: endpoint.method,
      path: endpoint.path,
      specHash: endpoint.specHash,
      mongoSnapshotId,
      commitSha,
    });
  }

  const deprecatedCount = await markMissingEndpointsDeprecated(repo.id, commitSha);
  if (deprecatedCount > 0) {
    console.log(
      `[scan] ${repo.owner}/${repo.name}: ${deprecatedCount} endpoint(s) no longer in spec, marked deprecated`
    );
  }

  console.log(`[scan] ${repo.owner}/${repo.name}: parsed ${endpoints.length} endpoint(s) from ${specPath}`);
}

async function scanDocPages(octokit: InstanceType<typeof Octokit>, repo: RepoRow, commitSha: string): Promise<void> {
  const { prefix, extensions } = parseDocsGlob(repo.docs_glob);
  const tree = await listTreeFiles(octokit, repo.owner, repo.name, commitSha);

  const docFiles = tree.filter(
    (entry) => entry.path.startsWith(prefix) && extensions.some((ext) => entry.path.endsWith(ext))
  );

  let changedCount = 0;
  const startedAt = Date.now();

  console.log(`[scan] ${repo.owner}/${repo.name}: ${docFiles.length} doc file(s) matching ${repo.docs_glob}`);

  for (const [index, file] of docFiles.entries()) {
    const fileStartedAt = Date.now();
    const content = await getBlobContent(octokit, repo.owner, repo.name, file.sha);
    const contentHash = sha256(content);

    const existing = await getDocPageByPath(repo.id, file.path);
    const isUnchanged = existing?.content_hash === contentHash;

    const mongoSnapshotId = isUnchanged && existing?.mongo_snapshot_id
      ? existing.mongo_snapshot_id
      : await storeDocSnapshot({
          repoId: repo.id,
          filePath: file.path,
          commitSha,
          content,
          contentHash,
        });

    const { id: docPageId, changed } = await upsertDocPage({
      repoId: repo.id,
      filePath: file.path,
      contentHash,
      mongoSnapshotId,
      commitSha,
    });
    if (changed) {
      changedCount++;
      // Best-effort: the MCP search_docs tool degrades gracefully (that
      // page just won't surface in similarity search) if this fails, so
      // it must never take down the scan itself. Only re-embed when
      // content actually changed — re-embedding unchanged pages on every
      // scan would be pure wasted work.
      const embedding = await embedText(content);
      if (embedding) {
        try {
          await updateDocPageEmbedding(docPageId, embedding);
        } catch (err) {
          // The comment above promised this can't take down the scan,
          // but only embedText() was actually swallowing failures — the
          // write itself was bare. pgvector enforces the column's exact
          // dimension, and OLLAMA_EMBED_MODEL is free-form text, so
          // pointing it at any non-768-dim model (mxbai-embed-large is
          // 1024, all-minilm is 384) threw here, escaped scanDocPages(),
          // and skipped both markScanned() and enqueueDriftCheck() —
          // meaning a mismatched embedding model silently disabled drift
          // detection entirely. assertEmbeddingDimension() at boot
          // should catch that first; this is the belt to its braces.
          console.warn(
            `[scan] ${repo.owner}/${repo.name}: could not store embedding for ${file.path} ` +
              `(search_docs won't surface this page; drift detection is unaffected):`,
            err
          );
        }
      }
    }

    // One line per file, because this loop is a blob fetch plus a Mongo
    // write plus a model call each — the slowest part of a canonical
    // scan, and previously entirely silent.
    console.log(
      `[scan] ${counter(index + 1, docFiles.length)}  ${truncate(file.path)}  ` +
        `${elapsed(fileStartedAt)}  ${changed ? "changed, re-embedded" : "unchanged"}`
    );
  }

  console.log(
    `[scan] ${repo.owner}/${repo.name}: ${docFiles.length} doc page(s) in ${elapsed(startedAt)}, ${changedCount} changed`
  );
}
