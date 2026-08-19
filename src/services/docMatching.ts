import type { EndpointRow } from "../repositories/endpoints.js";
import type { DocPageRow } from "../repositories/docPages.js";

/**
 * Pure decision logic for the drift-detection worker, split out from
 * services/driftDetection.ts (which is all I/O — Postgres, Mongo,
 * Claude) so the actual *rules* are unit-testable without mocking three
 * services.
 */

/**
 * Which doc pages plausibly describe this endpoint. Heuristic, not
 * exact — but boundary-aware: a naive `content.includes(path)` check
 * would wrongly match "/v1/users" *inside* a doc that only mentions
 * "/v1/users/{id}" (one path is literally a substring of the other).
 * This builds a regex that requires the match not be immediately
 * followed by another path segment, so "/v1/users" and
 * "/v1/users/{id}" are treated as the distinct endpoints they are.
 *
 * Also normalizes `{param}`-style placeholders to match docs that
 * render them differently (`:id`, a literal example value, etc).
 */
export function findReferencingDocPages(
  endpoint: Pick<EndpointRow, "path">,
  docPages: Array<DocPageRow & { content: string }>
): Array<DocPageRow & { content: string }> {
  const regex = pathToBoundaryAwareRegex(endpoint.path);
  return docPages.filter((doc) => regex.test(doc.content));
}

function pathToBoundaryAwareRegex(path: string): RegExp {
  const pattern = path
    .split(/(\{[^}]+\})/) // keep the {param} tokens as their own array entries
    .map((part) => (part.startsWith("{") && part.endsWith("}") ? "[^/\\s]+" : escapeRegExp(part)))
    .join("");

  // Not preceded/followed by another path-ish character — otherwise
  // "/v1/users" would match inside "/v1/users/{id}" or "/v1/usersList".
  return new RegExp(`(?<![\\w/])${pattern}(?![\\w/-])`, "i");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Should we spend an LLM call re-verifying this endpoint/doc pair?
 * Only when something changed since the last time it was verified —
 * never re-check a pair that's already known-fresh.
 */
export function needsSemanticCheck(
  endpoint: Pick<EndpointRow, "updated_at">,
  docPage: Pick<DocPageRow, "last_verified_at" | "updated_at">
): boolean {
  if (!docPage.last_verified_at) return true;
  const verifiedAt = new Date(docPage.last_verified_at).getTime();
  const endpointChangedAt = new Date(endpoint.updated_at).getTime();
  const docChangedAt = docPage.updated_at ? new Date(docPage.updated_at).getTime() : 0;
  return endpointChangedAt > verifiedAt || docChangedAt > verifiedAt;
}

export const DRIFT_SUMMARY_PREFIXES = {
  undocumented: "Undocumented endpoint:",
  semanticMismatch: "Documentation mismatch:",
} as const;
