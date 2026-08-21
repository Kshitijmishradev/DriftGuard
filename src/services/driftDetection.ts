import { findRepoByIdInternal } from "../repositories/repos.js";
import { listEndpointsForRepo } from "../repositories/endpoints.js";
import { listDocPagesForRepo, markDocPageVerified, type DocPageRow } from "../repositories/docPages.js";
import { createDriftEvent, hasOpenDriftEvent, resolveStaleDriftEvents } from "../repositories/driftEvents.js";
import { getDocSnapshotContent, getOpenApiEndpointFragment } from "./snapshots.js";
import { findReferencingDocPages, needsSemanticCheck, DRIFT_SUMMARY_PREFIXES } from "./docMatching.js";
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

  for (const endpoint of endpoints) {
    const referencingDocs = findReferencingDocPages(endpoint, docPagesWithContent);

    if (referencingDocs.length === 0) {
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
      undocumentedCount++;
      driftFoundCount++;
      continue;
    }

    // The endpoint IS documented now. If we'd previously flagged it as
    // undocumented, that's fixed — close it. Without this, a drift event
    // stays open forever after the problem is solved, and the dashboard
    // slowly fills with issues that no longer exist.
    driftResolvedCount += await resolveStaleDriftEvents(endpoint.id, DRIFT_SUMMARY_PREFIXES.undocumented);

    for (const doc of referencingDocs) {
      if (!needsSemanticCheck(endpoint, doc)) continue; // already verified since the last change — skip

      semanticCheckCount++;

      const specFragment = endpoint.mongo_snapshot_id
        ? await getOpenApiEndpointFragment(endpoint.mongo_snapshot_id, endpoint.method, endpoint.path)
        : null;

      const result = await checkSemanticDrift({
        endpointMethod: endpoint.method,
        endpointPath: endpoint.path,
        specFragment,
        docContent: doc.content,
      });

      if (!result) {
        // LLM unavailable/unconfigured/failed — structural checks already
        // ran above regardless, this just means we don't have a semantic
        // verdict for this pair yet. Not an error, just incomplete.
        continue;
      }

      if (result.severity === "none") {
        await markDocPageVerified(doc.id);
        // Same reasoning as the structural close above, but scoped to
        // the semantic prefix only — a clean semantic verdict says
        // nothing about whether some *other* endpoint issue is still real.
        driftResolvedCount += await resolveStaleDriftEvents(
          endpoint.id,
          DRIFT_SUMMARY_PREFIXES.semanticMismatch
        );
        continue;
      }

      const summary = `${DRIFT_SUMMARY_PREFIXES.semanticMismatch} ${doc.file_path} — ${result.summary}`;
      if (await hasOpenDriftEvent(endpoint.id, DRIFT_SUMMARY_PREFIXES.semanticMismatch)) {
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

  console.log(
    `[drift] ${repo.owner}/${repo.name}@${data.commitSha.slice(0, 7)}: ` +
      `${endpoints.length} endpoint(s), ${undocumentedCount} undocumented, ` +
      `${semanticCheckCount} semantic check(s) run, ${driftFoundCount} drift event(s) created, ` +
      `${driftResolvedCount} auto-resolved`
  );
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
