import { pgPool } from "../db/postgres.js";

export interface EndpointRow {
  id: string;
  repo_id: string;
  method: string;
  path: string;
  spec_hash: string;
  mongo_snapshot_id: string | null;
  is_deprecated: boolean;
  updated_at: string;
}

export interface UpsertEndpointParams {
  repoId: string;
  method: string;
  path: string;
  specHash: string;
  mongoSnapshotId: string;
  commitSha: string;
}

export async function upsertEndpoint(params: UpsertEndpointParams): Promise<void> {
  await pgPool.query(
    `INSERT INTO api_endpoints (repo_id, method, path, spec_hash, mongo_snapshot_id, last_seen_commit_sha)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (repo_id, method, path)
     DO UPDATE SET
       spec_hash = EXCLUDED.spec_hash,
       mongo_snapshot_id = EXCLUDED.mongo_snapshot_id,
       last_seen_commit_sha = EXCLUDED.last_seen_commit_sha,
       is_deprecated = false,
       updated_at = now()`,
    [params.repoId, params.method.toLowerCase(), params.path, params.specHash, params.mongoSnapshotId, params.commitSha]
  );
}

/** Endpoints that used to exist in this repo's spec but weren't seen in the latest scan. */
export async function markMissingEndpointsDeprecated(
  repoId: string,
  seenAtCommitSha: string
): Promise<number> {
  const { rowCount } = await pgPool.query(
    `UPDATE api_endpoints
     SET is_deprecated = true, updated_at = now()
     WHERE repo_id = $1 AND last_seen_commit_sha <> $2 AND is_deprecated = false`,
    [repoId, seenAtCommitSha]
  );
  return rowCount ?? 0;
}

export async function listEndpointsForRepo(repoId: string): Promise<EndpointRow[]> {
  const { rows } = await pgPool.query<EndpointRow>(
    `SELECT * FROM api_endpoints WHERE repo_id = $1 AND is_deprecated = false ORDER BY path, method`,
    [repoId]
  );
  return rows;
}
