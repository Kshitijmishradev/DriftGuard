import { pgPool } from "../db/postgres.js";

export interface UpsertDocPageParams {
  repoId: string;
  filePath: string;
  contentHash: string;
  mongoSnapshotId: string;
  commitSha: string;
}

/** Returns true if the doc page's content actually changed since last scan. */
export async function upsertDocPage(params: UpsertDocPageParams): Promise<boolean> {
  const { rows } = await pgPool.query<{ content_hash: string }>(
    `SELECT content_hash FROM doc_pages WHERE repo_id = $1 AND file_path = $2`,
    [params.repoId, params.filePath]
  );
  const previousHash = rows[0]?.content_hash;
  const changed = previousHash !== params.contentHash;

  await pgPool.query(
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
       updated_at = now()`,
    [params.repoId, params.filePath, params.contentHash, params.mongoSnapshotId, params.commitSha]
  );

  return changed;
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
