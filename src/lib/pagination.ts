/**
 * Keyset ("cursor") pagination helpers.
 *
 * Keyset rather than OFFSET on purpose. Drift events are ordered newest
 * first and new ones arrive while a client is paging, so an OFFSET-based
 * page 2 would silently re-show rows that page 1 already returned — and
 * OFFSET makes the database walk and discard every skipped row, so deep
 * pages get slower the further you go. A cursor naming the last row seen
 * has neither problem, and rides the existing
 * `drift_events_created_at_idx` index directly.
 *
 * The cursor is `created_at` plus `id`, not `created_at` alone: several
 * events are routinely written in the same transaction and can share a
 * timestamp to the microsecond, and a cursor that can't break that tie
 * either drops rows or repeats them.
 */

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

export interface Cursor {
  createdAt: string;
  id: string;
}

export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` to fetch the next page. Null means this was the last one. */
  nextCursor: string | null;
}

/**
 * Opaque to callers by design — base64url of "timestamp|uuid". Clients
 * that parse it will break when the sort key changes, so it is shaped to
 * discourage that without pretending to be encrypted; it carries no
 * information the caller wasn't already allowed to see.
 */
export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.createdAt}|${cursor.id}`, "utf8").toString("base64url");
}

/**
 * Returns null for anything unparseable rather than throwing. A bad
 * cursor is a client mistake, and answering it with the first page is
 * friendlier — and no less correct — than a 500.
 */
export function decodeCursor(raw: string | undefined | null): Cursor | null {
  if (!raw) return null;

  let decoded: string;
  try {
    decoded = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    return null;
  }

  const separator = decoded.lastIndexOf("|");
  if (separator <= 0) return null;

  const createdAt = decoded.slice(0, separator);
  const id = decoded.slice(separator + 1);

  if (!createdAt || !id) return null;
  if (Number.isNaN(Date.parse(createdAt))) return null;

  return { createdAt, id };
}

/** Clamps a caller-supplied page size into something the database is happy to serve. */
export function clampPageSize(requested: number | undefined): number {
  if (!requested || Number.isNaN(requested)) return DEFAULT_PAGE_SIZE;
  return Math.min(Math.max(Math.trunc(requested), 1), MAX_PAGE_SIZE);
}

/**
 * Turns an over-fetched row set into a page.
 *
 * Callers ask the database for `limit + 1` rows: if the extra one comes
 * back, there is at least one more page, and we know it without a second
 * COUNT query against a table that is only going to grow.
 */
export function toPage<T extends { id: string; created_at: string }>(
  rows: T[],
  limit: number
): Page<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];

  return {
    items,
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
  };
}
