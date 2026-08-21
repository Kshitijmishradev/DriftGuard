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

/** Same dedup check as hasOpenDriftEvent, but for doc-scoped events (e.g. agent reports) that have no endpoint_id. */
export async function hasOpenDriftEventForDocPage(docPageId: string, summaryPrefix: string): Promise<boolean> {
  const { rows } = await pgPool.query(
    `SELECT 1 FROM drift_events
     WHERE doc_page_id = $1 AND status = 'open' AND summary LIKE $2
     LIMIT 1`,
    [docPageId, `${summaryPrefix}%`]
  );
  return rows.length > 0;
}

export type DriftEventStatus = "acknowledged" | "resolved" | "ignored";

export async function listDriftEventsForRepo(
  repoId: string,
  status?: string
): Promise<DriftEventRow[]> {
  const { rows } = await pgPool.query<DriftEventRow>(
    status
      ? `SELECT * FROM drift_events WHERE repo_id = $1 AND status = $2 ORDER BY created_at DESC`
      : `SELECT * FROM drift_events WHERE repo_id = $1 ORDER BY created_at DESC`,
    status ? [repoId, status] : [repoId]
  );
  return rows;
}

/**
 * Status transition, scoped to the caller in a single statement rather
 * than a read-then-write: the ownership check and the update happen in
 * one round trip, so there's no window where the row could be deleted
 * (drift_events cascades from repos) between "confirmed it exists" and
 * "updated it" — which previously returned HTTP 200 with a null body.
 * A null return here means "doesn't exist OR isn't yours", deliberately
 * indistinguishable so this can't be used to probe for other users' ids.
 */
export async function updateDriftEventStatusForUser(
  userId: string,
  id: string,
  status: DriftEventStatus
): Promise<DriftEventRow | null> {
  const { rows } = await pgPool.query<DriftEventRow>(
    `UPDATE drift_events de
     SET status = $3,
         resolved_at = CASE WHEN $3 = 'resolved' THEN now() ELSE NULL END
     FROM repos r
     JOIN installations i ON i.id = r.installation_id
     WHERE de.id = $2
       AND de.repo_id = r.id
       AND i.installed_by_user_id = $1
     RETURNING de.*`,
    [userId, id, status]
  );
  return rows[0] ?? null;
}

/**
 * Called when a fresh semantic check comes back clean. Only resolves
 * events matching `summaryPrefix` — a clean *semantic* verdict says
 * nothing about whether the endpoint is still undocumented, so the
 * previous unfiltered version would silently resolve a genuine
 * "Undocumented endpoint" event and make real drift vanish from the
 * dashboard. Mirrors the prefix filter hasOpenDriftEvent already uses.
 */
export async function resolveStaleDriftEvents(
  endpointId: string,
  summaryPrefix: string
): Promise<number> {
  const { rowCount } = await pgPool.query(
    `UPDATE drift_events SET status = 'resolved', resolved_at = now()
     WHERE endpoint_id = $1 AND status = 'open' AND summary LIKE $2`,
    [endpointId, `${summaryPrefix}%`]
  );
  return rowCount ?? 0;
}
