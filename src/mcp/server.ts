import type { Express, Request, Response } from "express";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { env } from "../config/env.js";
import { pgPool } from "../db/postgres.js";
import { connectMongo } from "../db/mongo.js";
import { authenticateApiKey } from "../middleware/auth.js";
import { registerGetCurrentDocs } from "./tools/getCurrentDocs.js";
import { registerSearchDocs } from "./tools/searchDocs.js";
import { registerReportDocIssue } from "./tools/reportDocIssue.js";

/**
 * The MCP server is DriftGuard's second face: everything built in
 * Phases 0-2 keeps docs in sync with the API in the background; this
 * process is how an AI coding agent actually *consumes* that always-
 * current state at query time, over the Model Context Protocol.
 *
 * Deliberately a separate process from the Express API (src/index.ts)
 * and the BullMQ worker (src/jobs/worker.ts) — same pattern as the
 * worker, run with `npm run mcp:dev`.
 *
 * Being a separate process does NOT mean a separate security model.
 * It authenticates with the same API keys as the REST API (shared
 * `authenticateApiKey`), and the authenticated user is threaded into
 * every tool so their queries are scoped to that user's own repos. An
 * MCP client passes the key exactly like any HTTP client does:
 *
 *   Authorization: Bearer dg_live_...
 *
 * Stateless mode: a fresh McpServer + transport per request, no session
 * affinity. That's what makes per-request user scoping clean — the
 * server instance is built for one caller and thrown away, so there's
 * no cross-request state that could leak one user's context into
 * another's.
 */
function buildServer(userId: string): McpServer {
  const server = new McpServer({ name: "driftguard", version: "0.1.0" });
  registerGetCurrentDocs(server, userId);
  registerSearchDocs(server, userId);
  registerReportDocIssue(server, userId);
  return server;
}

/** JSON-RPC-shaped rejection: an MCP client parses this, an HTTP error page it would not. */
function sendUnauthorized(res: Response): void {
  res.status(401).json({
    jsonrpc: "2.0",
    error: {
      code: -32001,
      message: "Unauthorized: send a DriftGuard API key as `Authorization: Bearer <key>`",
    },
    id: null,
  });
}

/**
 * Builds the MCP Express app without connecting to anything or
 * listening — same split (and same reason) as buildApp() in
 * src/index.ts, so the auth boundary can be unit-tested with supertest
 * instead of only through the Mongo-dependent smoke test. A security
 * property that can only be checked when three services are running is
 * a security property that quietly stops being checked.
 */
export function buildMcpApp(): Express {
  const app = createMcpExpressApp();

  app.post("/mcp", async (req: Request, res: Response) => {
    const caller = await authenticateApiKey(req.header("authorization"));
    if (!caller) {
      sendUnauthorized(res);
      return;
    }

    const server = buildServer(caller.userId);
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on("close", () => {
        transport.close();
        server.close();
      });
    } catch (err) {
      console.error("[mcp] error handling request:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  // Streamable HTTP is bidirectional in general, but this server never
  // initiates server->client streams, so GET/DELETE (session resume /
  // teardown) aren't meaningful here — same as the SDK's own stateless
  // example.
  app.get("/mcp", (_req, res) => {
    res.writeHead(405).end(
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null })
    );
  });
  app.delete("/mcp", (_req, res) => {
    res.writeHead(405).end(
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null })
    );
  });

  return app;
}

async function main(): Promise<void> {
  await connectMongo();
  console.log("[mcp] connected to MongoDB");

  await pgPool.query("SELECT 1");
  console.log("[mcp] connected to PostgreSQL");

  buildMcpApp().listen(env.MCP_PORT, () => {
    console.log(`[mcp] DriftGuard MCP server listening on port ${env.MCP_PORT} (POST /mcp, API key required)`);
  });
}

// Same entrypoint guard as src/index.ts: importing this module for
// buildMcpApp() must not also try to connect to real databases and
// process.exit(1) when they aren't reachable.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[mcp] fatal startup error:", err);
    process.exit(1);
  });
}
