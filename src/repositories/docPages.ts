import { toSql } from "pgvector";
import { pgPool } from "../db/postgres.js";

export interface UpsertDocPageParams {
  repoId: string;
  filePath: string;
  contentHash: string;
  mongoSnapshotId: string;
  commitSha: string;
}

export interface UpsertDocPageResult {
  id: string;
  /** True if the doc page's content actually changed since last scan. */
  changed: boolean;
}

export async function upsertDocPage(params: UpsertDocPageParams): Promise<UpsertDocPageResult> {
  const { rows } = await pgPool.query<{ content_hash: string }>(
    `SELECT content_hash FROM doc_pages WHERE repo_id = $1 AND file_path = $2`,
    [params.repoId, params.filePath]
  );
  const previousHash = rows[0]?.content_hash;
  const changed = previousHash !== params.contentHash;

  const { rows: written } = await pgPool.query<{ id: string }>(
    `INSERT INTO doc_pages (repo_id, file_path, content_hash, mongo_snapshot_id, last_seen_commit_sha, last_verified_at)
     VALUES ($1, $2, $3, $4, $5, NULL)
     ON CONFLICT (repo_id, file_path)
     DO UPDATE SET
       content_hash = EXCLUDED.content_hash,
       mongo_snapshot_id = EXCLUDED.mongo_snapshot_id,
       last_seen_commit_sha = EXCLUDED.last_seen_commit_sha,
       -- only clear the "verified" stamp when content actually changed
       last_verified_at = CASE WHEN doc_pages.content_hash = EXCLUDED.content_hash
                                THEN doc_pages.last_verified_at ELSE NULL END,
       updated_at = now()
     RETURNING id`,
    [params.repoId, params.filePath, params.contentHash, params.mongoSnapshotId, params.commitSha]
  );

  return { id: written[0].id, changed };
}

export interface DocPageRow {
  id: string;
  repo_id: string;
  file_path: string;
  content_hash: string;
  mongo_snapshot_id: string | null;
  last_verified_at?: string | null;
  updated_at?: string;
}

export async function getDocPageByPath(repoId: string, filePath: string): Promise<DocPageRow | null> {
  const { rows } = await pgPool.query<DocPageRow>(
    `SELECT id, repo_id, file_path, content_hash, mongo_snapshot_id
     FROM doc_pages WHERE repo_id = $1 AND file_path = $2`,
    [repoId, filePath]
  );
  return rows[0] ?? null;
}

/** Stamps a doc page as "checked and accurate as of right now". */
export async function markDocPageVerified(docPageId: string): Promise<void> {
  await pgPool.query(`UPDATE doc_pages SET last_verified_at = now() WHERE id = $1`, [docPageId]);
}

export async function listDocPagesForRepo(repoId: string): Promise<DocPageRow[]> {
  const { rows } = await pgPool.query<DocPageRow>(
    `SELECT * FROM doc_pages WHERE repo_id = $1 ORDER BY file_path`,
    [repoId]
  );
  return rows;
}

/** Stores/replaces a doc page's embedding vector (768-dim, see migration 002). */
export async function updateDocPageEmbedding(docPageId: string, embedding: number[]): Promise<void> {
  await pgPool.query(`UPDATE doc_pages SET embedding = $1 WHERE id = $2`, [toSql(embedding), docPageId]);
}

export interface DocPageSearchResult extends DocPageRow {
  distance: number;
}

/**
 * Cosine-distance nearest-neighbor search (pgvector's `<=>` operator —
 * 0 is identical, 2 is opposite). This is what the MCP `search_docs`
 * tool calls: an agent asks a question, we embed the question the same
 * way we embedded the docs, and rank doc pages by how close they land
 * in vector space. Pages with no embedding yet (NULL) are excluded
 * automatically since `<=>` against NULL is NULL, not a match.
 */
export async function searchDocPagesByEmbedding(
  repoId: string,
  queryEmbedding: number[],
  limit = 5
): Promise<DocPageSearchResult[]> {
  const { rows } = await pgPool.query<DocPageSearchResult>(
    `SELECT *, embedding <=> $2 AS distance
     FROM doc_pages
     WHERE repo_id = $1 AND embedding IS NOT NULL
     ORDER BY embedding <=> $2
     LIMIT $3`,
    [repoId, toSql(queryEmbedding), limit]
  );
  return rows;
}
