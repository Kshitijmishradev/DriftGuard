import { Worker } from "bullmq";
import { env } from "../config/env.js";
import { connectMongo } from "../db/mongo.js";
import { pgPool } from "../db/postgres.js";
import { createRedisConnection } from "../config/redis.js";
import { DRIFT_CHECK_QUEUE, type DriftCheckJobData } from "./queue.js";
import { runDriftCheck } from "../services/driftDetection.js";

/**
 * Standalone process — run with `npm run worker:dev`, in a separate
 * terminal from `npm run dev`. This is deliberately NOT part of the
 * Express API: GitHub webhooks time out after 10 seconds, so the API
 * (Phase 1) just writes the scan results and enqueues a job, then
 * returns immediately. This process is the thing that actually picks
 * that job up and does the (potentially slow, LLM-involving) drift
 * check, on its own schedule, in its own process.
 */
async function main() {
  await connectMongo();
  console.log("[worker] connected to MongoDB");

  await pgPool.query("SELECT 1");
  console.log("[worker] connected to PostgreSQL");

  const worker = new Worker<DriftCheckJobData>(
    DRIFT_CHECK_QUEUE,
    async (job) => {
      console.log(`[worker] processing job ${job.id}: ${JSON.stringify(job.data)}`);
      await runDriftCheck(job.data);
    },
    {
      connection: createRedisConnection(),
      concurrency: 4, // a handful of scans/LLM calls in flight at once, not unbounded
    }
  );

  worker.on("completed", (job) => {
    console.log(`[worker] job ${job.id} completed`);
  });

  worker.on("failed", (job, err) => {
    console.error(`[worker] job ${job?.id} failed:`, err);
  });

  console.log(`[worker] listening on queue "${DRIFT_CHECK_QUEUE}" (LLM_PROVIDER=${env.LLM_PROVIDER})`);

  const shutdown = async (signal: string) => {
    console.log(`[worker] received ${signal}, shutting down gracefully`);
    await worker.close();
    await pgPool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[worker] fatal error during startup:", err);
  process.exit(1);
});
