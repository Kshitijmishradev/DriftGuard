import type { EndpointRow } from "../repositories/endpoints.js";
import type { DocPageRow } from "../repositories/docPages.js";

/**
 * Pure decision logic for the drift-detection worker, split out from
 * services/driftDetection.ts (which is all I/O — Postgres, Mongo,
 * Claude) so the actual *rules* are unit-testable without mocking three
 * services.
 */

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;
const METHOD_TOKEN_RE = new RegExp(`\\b(${HTTP_METHODS.join("|")})\\b`, "gi");

/**
 * Which doc pages plausibly describe this endpoint. Heuristic, not
 * exact, and deliberately careful about two different ways the obvious
 * implementation gets it wrong:
 *
 * 1. **Path boundaries.** A naive `content.includes(path)` would match
 *    "/v1/users" inside a doc that only documents "/v1/users/{id}",
 *    since one is literally a substring of the other. The regex below
 *    requires the match not be followed by another path segment.
 *
 * 2. **Method awareness.** Matching on path alone means `POST /v1/users`
 *    counts as documented merely because some doc says
 *    `GET /v1/users` — so adding a new method to an existing path, one
 *    of the most common real-world drift cases there is, would never be
 *    reported. The rule here: for each place the path appears, look at
 *    that line. If the line names an HTTP method, it only counts for
 *    *that* method. If the line names none, it counts for any method —
 *    prose like "the /v1/users endpoint accepts..." shouldn't be
 *    punished for being method-agnostic.
 *
 * Path params are normalized so `{id}` also matches docs written with
 * `:id` or a literal example value.
 */
export function findReferencingDocPages<T extends { content: string }>(
  endpoint: Pick<EndpointRow, "path" | "method">,
  docPages: T[]
): T[] {
  const regex = pathToBoundaryAwareRegex(endpoint.path);
  return docPages.filter((doc) => docReferencesEndpoint(doc.content, regex, endpoint.method));
}

function docReferencesEndpoint(content: string, pathRegex: RegExp, method: string): boolean {
  const wanted = method.toLowerCase();

  for (const line of content.split(/\r?\n/)) {
    if (!pathRegex.test(line)) continue;

    const methodsOnLine = (line.match(METHOD_TOKEN_RE) ?? []).map((m) => m.toLowerCase());

    // No method named on this line — ambiguous prose, count it.
    if (methodsOnLine.length === 0) return true;

    if (methodsOnLine.includes(wanted)) return true;
  }

  return false;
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

/** How one doc page's endpoint pairings came out during a single drift check. */
export interface DocVerdictTally {
  clean: number;
  drifted: number;
}

/**
 * Which doc pages earned a `last_verified_at` stamp at the end of a run.
 *
 * The stamp means "this page was checked and found accurate", and
 * needsSemanticCheck() uses it to skip pairs where nothing has changed
 * since. That combination makes an over-eager stamp expensive rather
 * than merely untidy: a page documenting several endpoints used to be
 * stamped the moment *any one* of them verified clean, which then
 * suppressed re-checks of the pairings on that same page that were
 * still wrong. Resolve or ignore those events once and the page was
 * never looked at again.
 *
 * So a page is only verified when every pairing examined this run came
 * back clean. `clean > 0` matters too — a page whose checks were all
 * skipped, or where the LLM was unreachable and returned no verdict,
 * has proven nothing and must not be stamped.
 */
export function docPagesToMarkVerified(
  verdicts: ReadonlyMap<string, DocVerdictTally>
): string[] {
  const verified: string[] = [];
  for (const [docPageId, tally] of verdicts) {
    if (tally.drifted === 0 && tally.clean > 0) verified.push(docPageId);
  }
  return verified;
}

export const DRIFT_SUMMARY_PREFIXES = {
  undocumented: "Undocumented endpoint:",
  semanticMismatch: "Documentation mismatch:",
  agentReported: "Agent-reported issue:",
} as const;
