import { pgPool } from "../db/postgres.js";
import { toPage, type Cursor, type Page } from "../lib/pagination.js";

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

/**
 * Dedup check for *semantic* events, which are about one endpoint as
 * described by one specific doc page.
 *
 * hasOpenDriftEvent() keys on endpoint_id alone, which is right for
 * structural drift (an endpoint is undocumented or it isn't) but wrong
 * here: when two doc pages both reference an endpoint and both are
 * inaccurate, the endpoint-wide check sees the first page's open event
 * and suppresses the second — so real drift on the second page is never
 * recorded at all. The summary embeds doc.file_path and the row stores a
 * distinct doc_page_id, so the dedup key has to include it too.
 */
export async function hasOpenSemanticDriftEvent(
  endpointId: string,
  docPageId: string,
  summaryPrefix: string
): Promise<boolean> {
  const { rows } = await pgPool.query(
    `SELECT 1 FROM drift_events
     WHERE endpoint_id = $1 AND doc_page_id = $2 AND status = 'open' AND summary LIKE $3
     LIMIT 1`,
    [endpointId, docPageId, `${summaryPrefix}%`]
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

/**
 * Unpaginated read, for internal callers that genuinely want the whole
 * set (summary counts, the MCP drift warning, smoke fixtures) — but
 * bounded, because "all rows for this repo" grows without limit and an
 * unbounded query is one busy monorepo away from an out-of-memory.
 */
export async function listDriftEventsForRepo(
  repoId: string,
  status?: string,
  limit = 500
): Promise<DriftEventRow[]> {
  const { rows } = await pgPool.query<DriftEventRow>(
    status
      ? `SELECT * FROM drift_events WHERE repo_id = $1 AND status = $2
         ORDER BY created_at DESC, id DESC LIMIT $3`
      : `SELECT * FROM drift_events WHERE repo_id = $1
         ORDER BY created_at DESC, id DESC LIMIT $2`,
    status ? [repoId, status, limit] : [repoId, limit]
  );
  return rows;
}

/**
 * The paginated read behind `GET /api/drift-events`.
 *
 * Over-fetches by one row so the caller learns whether another page
 * exists without a second COUNT — see lib/pagination.ts for why the
 * cursor is (created_at, id) and not an OFFSET.
 */
export async function listDriftEventsPage(params: {
  repoId: string;
  status?: string;
  limit: number;
  cursor: Cursor | null;
}): Promise<Page<DriftEventRow>> {
  const conditions = ["repo_id = $1"];
  const args: unknown[] = [params.repoId];

  if (params.status) {
    args.push(params.status);
    conditions.push(`status = $${args.length}`);
  }

  if (params.cursor) {
    args.push(params.cursor.createdAt, params.cursor.id);
    // Row-value comparison, so the tie-break on id is part of the same
    // index scan rather than a filter applied after the fact.
    conditions.push(`(created_at, id) < ($${args.length - 1}::timestamptz, $${args.length}::uuid)`);
  }

  args.push(params.limit + 1);

  const { rows } = await pgPool.query<DriftEventRow>(
    `SELECT * FROM drift_events
     WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC, id DESC
     LIMIT $${args.length}`,
    args
  );

  return toPage(rows, params.limit);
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

export interface ResolveStaleDriftEventsParams {
  endpointId: string;
  summaryPrefix: string;
  /**
   * Which page's events to close:
   *   - a doc page id -> only events raised about THAT page (semantic drift)
   *   - null          -> every open event on the endpoint matching the
   *                      prefix, regardless of page (structural drift,
   *                      whose events carry no doc_page_id at all)
   *
   * Deliberately required rather than optional. Leaving it out is not a
   * harmless default — it is precisely the bug this parameter exists to
   * prevent, and an optional field would let a future call site
   * reintroduce it silently.
   */
  docPageId: string | null;
}

/**
 * Closes drift events that a fresh check just proved stale.
 *
 * Two scoping rules, both learned the hard way:
 *
 * 1. **By prefix.** A clean *semantic* verdict says nothing about
 *    whether the endpoint is still undocumented, so an unfiltered
 *    resolve would silently close a genuine "Undocumented endpoint"
 *    event and make real drift vanish from the dashboard.
 *
 * 2. **By doc page.** Semantic events are about one endpoint *as
 *    described by one page*. This runs inside the per-doc loop, so
 *    without the doc_page_id predicate, verifying page A clean also
 *    closes page B's still-valid mismatch — and because
 *    needsSemanticCheck() then sees nothing changed about page B, it is
 *    never re-examined and the drift is gone for good.
 */
export async function resolveStaleDriftEvents(
  params: ResolveStaleDriftEventsParams
): Promise<number> {
  const { rowCount } = await pgPool.query(
    `UPDATE drift_events SET status = 'resolved', resolved_at = now()
     WHERE endpoint_id = $1
       AND status = 'open'
       AND summary LIKE $2
       AND ($3::uuid IS NULL OR doc_page_id = $3::uuid)`,
    [params.endpointId, `${params.summaryPrefix}%`, params.docPageId]
  );
  return rowCount ?? 0;
}
