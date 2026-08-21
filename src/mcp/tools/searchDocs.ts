import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { findRepoByOwnerAndNameForUser } from "../../repositories/repos.js";
import { searchDocPagesByEmbedding } from "../../repositories/docPages.js";
import { getDocSnapshotContent } from "../../services/snapshots.js";
import { embedText } from "../../services/embeddings.js";

const SNIPPET_LENGTH = 500;

/**
 * Semantic search over a repo's docs, for when an agent doesn't know
 * the exact file path — just what it's trying to find out ("how do I
 * authenticate", "rate limits"). Embeds the query with the same model
 * used to embed the docs (services/embeddings.ts) and ranks by cosine
 * distance via pgvector.
 */
export function registerSearchDocs(server: McpServer, userId: string): void {
  server.registerTool(
    "search_docs",
    {
      title: "Search docs",
      description:
        "Semantic search over a GitHub repo's documentation tracked by DriftGuard. " +
        "Use this when you don't know the exact doc file path — describe what you're looking for.",
      inputSchema: {
        owner: z.string().describe("GitHub repo owner/org"),
        repo: z.string().describe("GitHub repo name"),
        query: z.string().describe("What you're trying to find out, in natural language"),
        limit: z.number().int().min(1).max(20).default(5).describe("Max results to return"),
      },
    },
    async ({ owner, repo, query, limit }) => {
      const repoRow = await findRepoByOwnerAndNameForUser(userId, owner, repo);
      if (!repoRow) {
        return {
          content: [{ type: "text", text: `No repo "${owner}/${repo}" is tracked by DriftGuard.` }],
          isError: true,
        };
      }

      const queryEmbedding = await embedText(query);
      if (!queryEmbedding) {
        return {
          content: [
            {
              type: "text",
              text: "Embedding service (Ollama) is unreachable, so semantic search is unavailable right now. Try get_current_docs to list pages instead.",
            },
          ],
          isError: true,
        };
      }

      const results = await searchDocPagesByEmbedding(repoRow.id, queryEmbedding, limit);
      if (results.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `No embedded doc pages found for ${owner}/${repo} yet (docs may not have been scanned, or Ollama wasn't reachable during the scan).`,
            },
          ],
        };
      }

      const snippets = await Promise.all(
        results.map(async (r) => {
          const content = r.mongo_snapshot_id ? await getDocSnapshotContent(r.mongo_snapshot_id) : null;
          const snippet = content ? content.slice(0, SNIPPET_LENGTH) : "(content unavailable)";
          return `### ${r.file_path} (distance: ${r.distance.toFixed(3)})\n${snippet}${
            content && content.length > SNIPPET_LENGTH ? "..." : ""
          }`;
        })
      );

      return { content: [{ type: "text", text: snippets.join("\n\n") }] };
    }
  );
}
