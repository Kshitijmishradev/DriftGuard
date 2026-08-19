import { pgPool } from "../db/postgres.js";

export type DriftSeverity = "minor" | "breaking";
export type DriftKind = "undocumented_endpoint" | "semantic_mismatch";

export interface CreateDriftEventParams {
  repoId: string;
  endpointId: string | null;
  docPageId: string | null;
  severity: DriftSeverity;
  summary: string;
  suggestedFix?: string | null;
  commitSha: string;
}

export interface DriftEventRow {
  id: string;
  repo_id: string;
  endpoint_id: string | null;
  doc_page_id: string | null;
  severity: string;
  summary: string;
  suggested_fix: string | null;
  status: string;
  commit_sha: string;
  created_at: string;
}

export async function createDriftEvent(params: CreateDriftEventParams): Promise<DriftEventRow> {
  const { rows } = await pgPool.query<DriftEventRow>(
    `INSERT INTO drift_events (repo_id, endpoint_id, doc_page_id, severity, summary, suggested_fix, commit_sha, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')
     RETURNING *`,
    [params.repoId, params.endpointId, params.docPageId, params.severity, params.summary, params.suggestedFix ?? null, params.commitSha]
  );
  return rows[0];
}

/**
 * Prevents re-flagging the same problem on every single commit: if
 * there's already an open drift event for this endpoint that starts
 * with the same summary prefix (a cheap stand-in for "same kind of
 * issue"), skip creating a duplicate.
 */
export async function hasOpenDriftEvent(endpointId: string, summaryPrefix: string): Promise<boolean> {
  const { rows } = await pgPool.query(
    `SELECT 1 FROM drift_events
     WHERE endpoint_id = $1 AND status = 'open' AND summary LIKE $2
     LIMIT 1`,
    [endpointId, `${summaryPrefix}%`]
  );
  return rows.length > 0;
}

export async function listDriftEventsForRepo(repoId: string, status?: string) {
  const { rows } = await pgPool.query(
    status
      ? `SELECT * FROM drift_events WHERE repo_id = $1 AND status = $2 ORDER BY created_at DESC`
      : `SELECT * FROM drift_events WHERE repo_id = $1 ORDER BY created_at DESC`,
    status ? [repoId, status] : [repoId]
  );
  return rows;
}

export async function resolveStaleDriftEvents(endpointId: string): Promise<number> {
  // Called when a fresh semantic check comes back clean — auto-resolve
  // any previously open "semantic_mismatch"-style events for this
  // endpoint rather than leaving stale flags around forever.
  const { rowCount } = await pgPool.query(
    `UPDATE drift_events SET status = 'resolved', resolved_at = now()
     WHERE endpoint_id = $1 AND status = 'open'`,
    [endpointId]
  );
  return rowCount ?? 0;
}
