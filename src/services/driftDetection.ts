import { findRepoByIdInternal } from "../repositories/repos.js";
import { listEndpointsForRepo } from "../repositories/endpoints.js";
import { listDocPagesForRepo, markDocPageVerified, type DocPageRow } from "../repositories/docPages.js";
import {
  createDriftEvent,
  hasOpenDriftEvent,
  hasOpenSemanticDriftEvent,
  resolveStaleDriftEvents,
} from "../repositories/driftEvents.js";
import { getDocSnapshotContent, getOpenApiEndpointFragment } from "./snapshots.js";
import { extractEndpointFragment } from "./openapiParser.js";
import { counter, elapsed, method, truncate } from "../lib/progress.js";
import type { PreviewScan } from "./scan.js";
import {
  findReferencingDocPages,
  needsSemanticCheck,
  docPagesToMarkVerified,
  DRIFT_SUMMARY_PREFIXES,
  type DocVerdictTally,
} from "./docMatching.js";
import { checkSemanticDrift } from "./llm/index.js";
import type { DriftCheckJobData } from "../jobs/queue.js";

/**
 * The actual "what's stale" decision logic for one repo at one commit.
 * Called by jobs/worker.ts whenever a scan (Phase 1) finishes and
 * enqueues a drift-check job. Two layers, cheapest first:
 *
 *  1. Structural: does ANY doc page even mention this endpoint? Free,
 *     deterministic, always runs — no LLM involved.
 *  2. Semantic: for endpoints that *are* documented, is the doc still
 *     accurate? Only runs when something changed since the doc was last
 *     verified, and only via checkSemanticDrift() (Anthropic or Ollama,
 *     picked by LLM_PROVIDER — see services/llm/index.ts).
 */
export async function runDriftCheck(data: DriftCheckJobData): Promise<void> {
  const repo = await findRepoByIdInternal(data.repoId);
  if (!repo) {
    console.warn(`[drift] repo ${data.repoId} not found (deleted since the job was queued?) — skipping`);
    return;
  }

  const [endpoints, docPages] = await Promise.all([
    listEndpointsForRepo(repo.id),
    listDocPagesForRepo(repo.id),
  ]);

  // Pull every doc page's actual content once up front — findReferencingDocPages
  // needs the text, and we'd otherwise re-fetch the same doc from Mongo once
  // per endpoint (N endpoints x same doc = wasteful round trips).
  const docPagesWithContent = await attachContent(docPages);

  let undocumentedCount = 0;
  let semanticCheckCount = 0;
  let driftFoundCount = 0;
  let driftResolvedCount = 0;

  // Semantic verdicts collected per doc page across the whole endpoint
  // loop. A page can't be judged accurate until every endpoint that
  // references it has had its say, so the last_verified_at stamps are
  // applied after the loop rather than inside it — see
  // docPagesToMarkVerified().
  const docVerdicts = new Map<string, DocVerdictTally>();

  const startedAt = Date.now();
  console.log(
    `[drift] ${repo.owner}/${repo.name}@${data.commitSha.slice(0, 7)} — ` +
      `${endpoints.length} endpoint(s), ${docPages.length} doc page(s)`
  );

  for (const [index, endpoint] of endpoints.entries()) {
    const referencingDocs = findReferencingDocPages(endpoint, docPagesWithContent);
    const label = `${counter(index + 1, endpoints.length)}  ${method(endpoint.method)} ${truncate(endpoint.path)}`;

    if (referencingDocs.length === 0) {
      console.log(`[drift] ${label}  UNDOCUMENTED`);
      // Counted here, before the dedup check below, because this counter
      // reports what the scan *found*. Incrementing it after the early
      // return meant a repo with real undocumented endpoints logged
      // "0 undocumented" on every run after the first — which reads as
      // "nothing is undocumented" exactly when something is.
      undocumentedCount++;

      const summary = `${DRIFT_SUMMARY_PREFIXES.undocumented} ${endpoint.method.toUpperCase()} ${endpoint.path} has no matching documentation page.`;

      if (await hasOpenDriftEvent(endpoint.id, DRIFT_SUMMARY_PREFIXES.undocumented)) {
        continue; // already flagged and still open — don't spam a duplicate every commit
      }

      await createDriftEvent({
        repoId: repo.id,
        endpointId: endpoint.id,
        docPageId: null,
        severity: "breaking",
        summary,
        commitSha: data.commitSha,
      });
      driftFoundCount++;
      continue;
    }

    // The endpoint IS documented now. If we'd previously flagged it as
    // undocumented, that's fixed — close it. Without this, a drift event
    // stays open forever after the problem is solved, and the dashboard
    // slowly fills with issues that no longer exist.
    //
    // docPageId is null on purpose: structural events are raised against
    // the endpoint with no page attached, so there is no page to scope to.
    driftResolvedCount += await resolveStaleDriftEvents({
      endpointId: endpoint.id,
      summaryPrefix: DRIFT_SUMMARY_PREFIXES.undocumented,
      docPageId: null,
    });

    const stale = referencingDocs.filter((doc) => needsSemanticCheck(endpoint, doc));
    console.log(
      `[drift] ${label}  ${referencingDocs.length} page(s)` +
        (stale.length === 0 ? "  all verified, skipping" : `, ${stale.length} to check`)
    );

    for (const doc of referencingDocs) {
      // Already verified since the last change to either side — nothing
      // has happened that could have made this pair wrong.
      if (!needsSemanticCheck(endpoint, doc)) continue;

      semanticCheckCount++;

      const specFragment = endpoint.mongo_snapshot_id
        ? await getOpenApiEndpointFragment(endpoint.mongo_snapshot_id, endpoint.method, endpoint.path)
        : null;

      const checkStartedAt = Date.now();
      const result = await checkSemanticDrift({
        endpointMethod: endpoint.method,
        endpointPath: endpoint.path,
        specFragment,
        docContent: doc.content,
      });
      console.log(
        `[drift]            ↳ ${truncate(doc.file_path)}  ${elapsed(checkStartedAt)}  ` +
          (!result ? "no verdict (model unavailable)" : result.severity === "none" ? "clean" : result.severity)
      );

      if (!result) {
        // LLM unavailable/unconfigured/failed — structural checks already
        // ran above regardless, this just means we don't have a semantic
        // verdict for this pair yet. Not an error, just incomplete.
        continue;
      }

      const tally = docVerdicts.get(doc.id) ?? { clean: 0, drifted: 0 };
      docVerdicts.set(doc.id, tally);

      if (result.severity === "none") {
        tally.clean++;

        // Scoped two ways, and both matter. By prefix, because a clean
        // semantic verdict says nothing about whether the endpoint is
        // still undocumented. By doc page, because this runs once per
        // referencing page — without it, page A verifying clean would
        // close page B's still-valid mismatch, and needsSemanticCheck()
        // would then skip B forever since nothing about B changed.
        driftResolvedCount += await resolveStaleDriftEvents({
          endpointId: endpoint.id,
          summaryPrefix: DRIFT_SUMMARY_PREFIXES.semanticMismatch,
          docPageId: doc.id,
        });
        continue;
      }

      tally.drifted++;

      const summary = `${DRIFT_SUMMARY_PREFIXES.semanticMismatch} ${doc.file_path} — ${result.summary}`;

      // Dedup on (endpoint, page), not endpoint alone: two pages
      // describing the same endpoint can each be wrong in their own way,
      // and those are two separate events to fix.
      if (
        await hasOpenSemanticDriftEvent(
          endpoint.id,
          doc.id,
          DRIFT_SUMMARY_PREFIXES.semanticMismatch
        )
      ) {
        continue;
      }

      await createDriftEvent({
        repoId: repo.id,
        endpointId: endpoint.id,
        docPageId: doc.id,
        severity: result.severity,
        summary,
        suggestedFix: result.suggestedFix,
        commitSha: data.commitSha,
      });
      driftFoundCount++;
    }
  }

  // Only now, with every endpoint's verdict in, is it safe to say which
  // pages are actually accurate. Stamping inside the loop above meant a
  // page shared by two endpoints got marked verified off the first clean
  // one, hiding the second's drift from every future run.
  const verifiedDocPageIds = docPagesToMarkVerified(docVerdicts);
  for (const docPageId of verifiedDocPageIds) {
    await markDocPageVerified(docPageId);
  }

  console.log(
    `[drift] done in ${elapsed(startedAt)} — ${undocumentedCount} undocumented, ` +
      `${semanticCheckCount} semantic check(s) run, ${driftFoundCount} event(s) created, ` +
      `${driftResolvedCount} auto-resolved, ${verifiedDocPageIds.length} page(s) verified`
  );
}

/** One problem found on a PR's head commit, held in memory and persisted nowhere. */
export interface PreviewFinding {
  kind: "undocumented" | "semantic_mismatch";
  method: string;
  path: string;
  /** The doc page the mismatch is about; absent for undocumented endpoints. */
  filePath?: string;
  severity: "minor" | "breaking";
  summary: string;
  suggestedFix?: string | null;
}

export interface PreviewAnalysis {
  findings: PreviewFinding[];
  endpointsAnalyzed: number;
  semanticChecksRun: number;
  /**
   * Endpoint/page pairs that were eligible for a semantic check but hit
   * the ceiling. Surfaced rather than swallowed: a report that quietly
   * stopped looking reads exactly like a report that found nothing.
   */
  semanticChecksSkipped: number;
}

export interface PreviewOptions {
  /**
   * Ceiling on LLM calls for one analysis. Structural detection is free
   * and always runs on everything; only the semantic layer is capped.
   *
   * There has to be a ceiling. A 300-endpoint spec with docs on every
   * one would otherwise fire 300 sequential model calls from a single
   * webhook — minutes of wall-clock on a local Ollama, and a bill on a
   * hosted provider — with no upper bound the author ever chose.
   */
  maxSemanticChecks?: number;
}

const DEFAULT_MAX_SEMANTIC_CHECKS = 50;

/**
 * Runs the same two-layer analysis as runDriftCheck(), but over a
 * commit read straight from GitHub rather than rows in Postgres, and
 * writes nothing anywhere.
 *
 * This is what makes the PR bot possible without the destructive
 * behaviour described in previewScanAtCommit(): the findings describe
 * the PR's head commit, get reported on the pull request, and vanish.
 * The repo's canonical state keeps describing the default branch, which
 * is the only thing `get_current_docs` should ever serve.
 *
 * It is also what the Phase 6 case study runs, unchanged, against public
 * repos — the numbers in that report come from this function and not
 * from a separate implementation written to flatter it.
 */
export async function analyzePreviewDrift(
  preview: PreviewScan,
  opts: PreviewOptions = {}
): Promise<PreviewAnalysis> {
  const maxSemanticChecks = opts.maxSemanticChecks ?? DEFAULT_MAX_SEMANTIC_CHECKS;

  const findings: PreviewFinding[] = [];
  let semanticChecksRun = 0;
  let semanticChecksSkipped = 0;

  const total = preview.endpoints.length;
  const startedAt = Date.now();

  console.log(
    `[analyze] ${total} endpoint(s) against ${preview.docPages.length} doc page(s)` +
      `, ceiling ${maxSemanticChecks} semantic check(s)`
  );

  for (const [index, endpoint] of preview.endpoints.entries()) {
    const referencingDocs = findReferencingDocPages(endpoint, preview.docPages);
    const label = `${counter(index + 1, total)}  ${method(endpoint.method)} ${truncate(endpoint.path)}`;

    if (referencingDocs.length === 0) {
      console.log(`[analyze] ${label}  UNDOCUMENTED`);
      findings.push({
        kind: "undocumented",
        method: endpoint.method,
        path: endpoint.path,
        severity: "breaking",
        summary: `${endpoint.method.toUpperCase()} ${endpoint.path} has no matching documentation page.`,
      });
      continue;
    }

    console.log(`[analyze] ${label}  ${referencingDocs.length} page(s)`);

    // Unlike the canonical path there is no last_verified_at to consult
    // — a preview is a fresh question every time — so every documented
    // endpoint is eligible, up to the ceiling.
    for (const doc of referencingDocs) {
      if (semanticChecksRun >= maxSemanticChecks) {
        semanticChecksSkipped++;
        console.log(`[analyze]            ↳ ${truncate(doc.filePath)}  skipped (ceiling reached)`);
        continue;
      }
      semanticChecksRun++;

      const checkStartedAt = Date.now();
      const result = await checkSemanticDrift({
        endpointMethod: endpoint.method,
        endpointPath: endpoint.path,
        specFragment: extractEndpointFragment(preview.spec, endpoint.method, endpoint.path),
        docContent: doc.content,
      });
      const took = elapsed(checkStartedAt);

      // The verdict is printed per pair because this is the expensive,
      // opaque part: a model returning "mismatch" on a page you believe
      // is accurate is worth seeing as it happens, not buried in a total.
      const verdict = !result ? "no verdict (model unavailable)" : result.severity === "none" ? "clean" : result.severity;
      console.log(`[analyze]            ↳ ${truncate(doc.filePath)}  ${took}  ${verdict}`);

      if (!result || result.severity === "none") continue;

      findings.push({
        kind: "semantic_mismatch",
        method: endpoint.method,
        path: endpoint.path,
        filePath: doc.filePath,
        severity: result.severity,
        summary: result.summary,
        suggestedFix: result.suggestedFix,
      });
    }
  }

  const undocumented = findings.filter((f) => f.kind === "undocumented").length;
  console.log(
    `[analyze] done in ${elapsed(startedAt)} — ${undocumented} undocumented, ` +
      `${findings.length - undocumented} mismatch(es), ${semanticChecksRun} check(s) run` +
      (semanticChecksSkipped > 0 ? `, ${semanticChecksSkipped} skipped` : "")
  );

  return {
    findings,
    endpointsAnalyzed: total,
    semanticChecksRun,
    semanticChecksSkipped,
  };
}

async function attachContent(docPages: DocPageRow[]): Promise<Array<DocPageRow & { content: string }>> {
  const withContent = await Promise.all(
    docPages.map(async (doc) => ({
      ...doc,
      content: doc.mongo_snapshot_id ? (await getDocSnapshotContent(doc.mongo_snapshot_id)) ?? "" : "",
    }))
  );
  return withContent;
}
