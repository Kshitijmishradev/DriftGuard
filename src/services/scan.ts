import type { Octokit } from "@octokit/core";
import yaml from "js-yaml";
import { sha256 } from "../lib/hash.js";
import { parseOpenApiSpec } from "./openapiParser.js";
import { getFileContent, getBlobContent, listTreeFiles, parseDocsGlob } from "./githubContent.js";
import { storeDocSnapshot, storeOpenApiSnapshot } from "./snapshots.js";
import type { RepoRow } from "../repositories/repos.js";
import { setOpenApiSpecPath, markScanned } from "../repositories/repos.js";
import { upsertEndpoint, markMissingEndpointsDeprecated } from "../repositories/endpoints.js";
import { upsertDocPage, updateDocPageEmbedding, getDocPageByPath } from "../repositories/docPages.js";
import { enqueueDriftCheck } from "../jobs/queue.js";
import { embedText } from "./embeddings.js";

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
  commitSha: string,
  opts: { pullRequestNumber?: number } = {}
): Promise<void> {
  const specPath = await resolveOpenApiSpecPath(octokit, repo, commitSha);

  if (specPath) {
    await scanOpenApiSpec(octokit, repo, specPath, commitSha);
  } else {
    console.warn(`[scan] ${repo.owner}/${repo.name}: no OpenAPI spec found, skipping endpoint scan`);
  }

  await scanDocPages(octokit, repo, commitSha);

  await markScanned(repo.id, commitSha);
  await enqueueDriftCheck({
    repoId: repo.id,
    commitSha,
    pullRequestNumber: opts.pullRequestNumber,
  });
}

async function resolveOpenApiSpecPath(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  commitSha: string
): Promise<string | null> {
  if (repo.openapi_spec_path) return repo.openapi_spec_path;

  for (const candidate of OPENAPI_SPEC_CANDIDATES) {
    const file = await getFileContent(octokit, repo.owner, repo.name, candidate, commitSha);
    if (file) {
      await setOpenApiSpecPath(repo.id, candidate);
      return candidate;
    }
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

  for (const file of docFiles) {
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
        await updateDocPageEmbedding(docPageId, embedding);
      }
    }
  }

  console.log(
    `[scan] ${repo.owner}/${repo.name}: scanned ${docFiles.length} doc page(s), ${changedCount} changed`
  );
}
