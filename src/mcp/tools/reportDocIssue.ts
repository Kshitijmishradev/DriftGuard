import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { findRepoByOwnerAndNameForUser } from "../../repositories/repos.js";
import { getDocPageByPath } from "../../repositories/docPages.js";
import { createDriftEvent, hasOpenDriftEventForDocPage } from "../../repositories/driftEvents.js";
import { DRIFT_SUMMARY_PREFIXES } from "../../services/docMatching.js";

/**
 * The write-path counterpart to get_current_docs/search_docs: lets an
 * agent flag a doc it just used as wrong, even if DriftGuard's own
 * automated scan hasn't caught it yet (e.g. the docs contradict the
 * actual API behavior the agent just observed, not just the spec).
 * These land in the same drift_events table as automated findings, just
 * tagged with a distinct summary prefix so they're easy to filter.
 */
export function registerReportDocIssue(server: McpServer, userId: string): void {
  server.registerTool(
    "report_doc_issue",
    {
      title: "Report a doc issue",
      description:
        "Flag a documentation page as inaccurate or outdated. Use this when you've followed a doc's " +
        "instructions and they didn't match reality. Creates a drift event for a human to review.",
      inputSchema: {
        owner: z.string().describe("GitHub repo owner/org"),
        repo: z.string().describe("GitHub repo name"),
        path: z.string().describe("Doc file path the issue is about, e.g. \"docs/api/users.mdx\""),
        issue: z.string().describe("What's wrong — be specific about what the doc says vs. what's actually true"),
      },
    },
    async ({ owner, repo, path, issue }) => {
      const repoRow = await findRepoByOwnerAndNameForUser(userId, owner, repo);
      if (!repoRow) {
        return {
          content: [{ type: "text", text: `No repo "${owner}/${repo}" is tracked by DriftGuard.` }],
          isError: true,
        };
      }

      const page = await getDocPageByPath(repoRow.id, path);
      if (!page) {
        return {
          content: [{ type: "text", text: `No doc page found at "${path}" in ${owner}/${repo}.` }],
          isError: true,
        };
      }

      const summary = `${DRIFT_SUMMARY_PREFIXES.agentReported} ${issue}`;

      // Dedup against any already-open agent report on this same page —
      // doesn't try to dedup on the *content* of the issue text, just
      // "is there already an open agent report here at all", to avoid a
      // flood of duplicates if an agent calls this repeatedly.
      const alreadyOpen = await hasOpenDriftEventForDocPage(page.id, DRIFT_SUMMARY_PREFIXES.agentReported);
      if (alreadyOpen) {
        return {
          content: [
            { type: "text", text: `An agent-reported issue is already open for "${path}" — not creating a duplicate.` },
          ],
        };
      }

      await createDriftEvent({
        repoId: repoRow.id,
        endpointId: null,
        docPageId: page.id,
        severity: "minor",
        summary,
        suggestedFix: null,
        // Not tied to a specific automated scan — stamp with the repo's
        // most recently scanned commit as the closest available context.
        commitSha: repoRow.last_scanned_sha ?? "unknown",
      });

      return { content: [{ type: "text", text: `Reported. Thanks — a human will review this drift event.` }] };
    }
  );
}
