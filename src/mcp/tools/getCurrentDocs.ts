import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { findRepoByOwnerAndNameForUser } from "../../repositories/repos.js";
import { getDocPageByPath, listDocPagesForRepo } from "../../repositories/docPages.js";
import { listDriftEventsForRepo } from "../../repositories/driftEvents.js";
import { getDocSnapshotContent } from "../../services/snapshots.js";

/**
 * This is the whole point of the MCP server: an AI coding agent asks
 * "what do the docs currently say", and gets DriftGuard's answer
 * instead of whatever stale copy got fine-tuned into a base model or
 * sits in a training snapshot. Two modes: no `path` lists every known
 * doc page (so the agent can figure out what exists), a `path` returns
 * that page's live content plus any open drift warnings against it.
 */
export function registerGetCurrentDocs(server: McpServer, userId: string): void {
  server.registerTool(
    "get_current_docs",
    {
      title: "Get current docs",
      description:
        "Fetch the current, up-to-date documentation for a GitHub repo tracked by DriftGuard. " +
        "Call with only owner/repo to list available doc pages. Call with a path to get that page's " +
        "live content plus any known drift warnings against it.",
      inputSchema: {
        owner: z.string().describe("GitHub repo owner/org, e.g. \"mintlify\""),
        repo: z.string().describe("GitHub repo name, e.g. \"docs\""),
        path: z
          .string()
          .optional()
          .describe("Doc file path within the repo, e.g. \"docs/api/users.mdx\". Omit to list all pages."),
      },
    },
    async ({ owner, repo, path }) => {
      const repoRow = await findRepoByOwnerAndNameForUser(userId, owner, repo);
      if (!repoRow) {
        return {
          content: [{ type: "text", text: `No repo "${owner}/${repo}" is tracked by DriftGuard.` }],
          isError: true,
        };
      }

      if (!path) {
        const pages = await listDocPagesForRepo(repoRow.id);
        if (pages.length === 0) {
          return { content: [{ type: "text", text: `No doc pages have been scanned for ${owner}/${repo} yet.` }] };
        }
        const list = pages.map((p) => `- ${p.file_path}`).join("\n");
        return { content: [{ type: "text", text: `Doc pages tracked for ${owner}/${repo}:\n${list}` }] };
      }

      const page = await getDocPageByPath(repoRow.id, path);
      if (!page || !page.mongo_snapshot_id) {
        return {
          content: [{ type: "text", text: `No doc page found at "${path}" in ${owner}/${repo}.` }],
          isError: true,
        };
      }

      const content = await getDocSnapshotContent(page.mongo_snapshot_id);
      if (content === null) {
        return {
          content: [{ type: "text", text: `Doc page "${path}" is tracked but its content snapshot is missing.` }],
          isError: true,
        };
      }

      const openEvents = (await listDriftEventsForRepo(repoRow.id, "open")).filter(
        (e) => e.doc_page_id === page.id
      );
      const warning =
        openEvents.length > 0
          ? `\n\n⚠️ ${openEvents.length} open drift warning(s) for this page:\n` +
            openEvents.map((e) => `- ${e.summary}`).join("\n")
          : "";

      return { content: [{ type: "text", text: content + warning }] };
    }
  );
}
