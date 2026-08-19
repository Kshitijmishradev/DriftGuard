import express from "express";
import { env } from "./config/env.js";
import { connectMongo } from "./db/mongo.js";
import { pgPool } from "./db/postgres.js";
import { healthRouter } from "./routes/health.js";
import { githubWebhookRouter } from "./routes/githubWebhook.js";
import { reposRouter } from "./routes/repos.js";
import { driftEventsRouter } from "./routes/driftEvents.js";
import { errorHandler } from "./middleware/errorHandler.js";

async function main() {
  // The GitHub webhook route needs the raw request body for signature
  // verification, so it's mounted before express.json() with its own
  // raw-body parsing — see routes/githubWebhook.ts.
  const app = express();

  app.use("/webhooks/github", githubWebhookRouter);

  app.use(express.json());

  app.use(healthRouter);
  app.use("/api/repos", reposRouter);
  app.use("/api/drift-events", driftEventsRouter);

  app.use(errorHandler);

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

main().catch((err) => {
  console.error("[boot] fatal error during startup:", err);
  process.exit(1);
});
