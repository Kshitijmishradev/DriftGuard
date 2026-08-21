import express, { type Express } from "express";
import { fileURLToPath } from "node:url";
import { env } from "./config/env.js";
import { connectMongo } from "./db/mongo.js";
import { pgPool } from "./db/postgres.js";
import { healthRouter } from "./routes/health.js";
import { githubWebhookRouter } from "./routes/githubWebhook.js";
import { reposRouter } from "./routes/repos.js";
import { driftEventsRouter } from "./routes/driftEvents.js";
import { apiKeysRouter } from "./routes/apiKeys.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { requireApiKey } from "./middleware/auth.js";
import { requestContext } from "./middleware/requestContext.js";
import { createRateLimiter } from "./middleware/rateLimit.js";

/**
 * Builds the Express app without starting it listening or touching the
 * database — split out from main() so route/middleware tests can drive
 * requests through the real app (via supertest) with the repository
 * layer mocked, instead of needing a live Postgres/Mongo.
 */
export function buildApp(): Express {
  // The GitHub webhook route needs the raw request body for signature
  // verification, so it's mounted before express.json() with its own
  // raw-body parsing — see routes/githubWebhook.ts.
  const app = express();

  // First in the chain so even a request that dies in body parsing gets
  // an id and an access-log line.
  app.use(requestContext);

  app.use("/webhooks/github", githubWebhookRouter);

  app.use(express.json());

  app.use(healthRouter);

  // One limiter instance shared by every API route, so a caller's budget
  // is their budget across the whole surface rather than per-router.
  // Mounted after requireApiKey because it meters per authenticated
  // user, and an unauthenticated request has no meaningful identity to
  // meter. The webhook route is deliberately excluded — that traffic is
  // GitHub's, already signature-gated, and rate-limiting it would just
  // drop deliveries.
  const rateLimit = createRateLimiter();

  // /api/api-keys is intentionally behind requireApiKey even though
  // that's a bit circular ("you need a key to manage your keys") — see
  // scripts/create-api-key.ts for how the very first key gets minted.
  app.use("/api/repos", requireApiKey, rateLimit, reposRouter);
  app.use("/api/drift-events", requireApiKey, rateLimit, driftEventsRouter);
  app.use("/api/api-keys", requireApiKey, rateLimit, apiKeysRouter);

  // Without this, an unmatched route falls through to Express's default
  // handler, which returns `Cannot GET /api/typo` as text/html — so a
  // client doing res.json() in its error path throws a parse error
  // instead of surfacing "not found". Every other error this API emits
  // is {"error": "..."}; this keeps that contract total.
  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  app.use(errorHandler);

  return app;
}

async function main() {
  const app = buildApp();

  await connectMongo();
  console.log("[boot] connected to MongoDB");

  await pgPool.query("SELECT 1");
  console.log("[boot] connected to PostgreSQL");

  const server = app.listen(env.PORT, () => {
    console.log(`[boot] DriftGuard API listening on :${env.PORT} (${env.NODE_ENV})`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[boot] received ${signal}, shutting down gracefully`);
    server.close();
    await pgPool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

// Only actually boot (connect to real DBs, start listening) when this
// file is run directly as the entrypoint (`tsx src/index.ts`) — not
// when something else `import`s it just to reuse `buildApp()`, e.g.
// scripts/smoke-api.ts or the route tests driving the app via
// supertest with the repository layer mocked. Without this guard,
// merely importing this module for buildApp() would also try to
// connect to a real Postgres/Mongo and process.exit(1) if they're not
// reachable — exactly the kind of import-time side effect that made
// this module hard to reuse in the first place.
const isMainModule = process.argv[1] === fileURLToPath(import.meta.url);

if (isMainModule) {
  main().catch((err) => {
    console.error("[boot] fatal error during startup:", err);
    process.exit(1);
  });
}
