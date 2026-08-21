import { Worker } from "bullmq";
import { env } from "../config/env.js";
import { connectMongo } from "../db/mongo.js";
import { pgPool } from "../db/postgres.js";
import { createRedisConnection } from "../config/redis.js";
import { getGithubApp } from "../config/github.js";
import {
  DRIFT_CHECK_QUEUE,
  REPO_SCAN_QUEUE,
  type DriftCheckJobData,
  type RepoScanJobData,
} from "./queue.js";
import { runDriftCheck, analyzePreviewDrift } from "../services/driftDetection.js";
import { scanRepoAtCommit, previewScanAtCommit } from "../services/scan.js";
import { reportDriftOnPullRequest } from "../services/prBot.js";
import { findRepoByIdInternal } from "../repositories/repos.js";
import { assertEmbeddingDimension } from "../services/embeddings.js";

/**
 * Standalone process — run with `npm run worker:dev`, in a separate
 * terminal from `npm run dev`. It consumes two queues:
 *
 *   repo-scan    Walks a commit's git tree, fetches every doc blob and
 *                the OpenAPI spec, writes snapshots, computes embeddings.
 *                Used to run inline in the webhook request, which could
 *                not finish inside GitHub's ten-second delivery window
 *                on any real repo.
 *   drift-check  The structural + semantic analysis, including LLM calls.
 *
 * They are separate queues rather than one because they fail for
 * different reasons and deserve different retry behaviour: a scan fails
 * on GitHub rate limits, a drift check on an unreachable model. Keeping
 * them apart also means a backed-up LLM never delays ingestion.
 */
async function main() {
  await connectMongo();
  console.log("[worker] connected to MongoDB");

  await pgPool.query("SELECT 1");
  console.log("[worker] connected to PostgreSQL");

  // Fails fast on a misconfigured embedding model rather than throwing
  // from the first UPDATE mid-scan — which used to abort the scan before
  // it enqueued anything, silently disabling drift detection entirely.
  await assertEmbeddingDimension();

  const connection = createRedisConnection();

  const scanWorker = new Worker<RepoScanJobData>(
    REPO_SCAN_QUEUE,
    async (job) => {
      const { repoId, githubInstallationId, commitSha, pullRequestNumber, deliveryId } = job.data;
      const where = `${commitSha.slice(0, 7)}${pullRequestNumber ? ` (PR #${pullRequestNumber})` : ""}`;
      console.log(`[worker] scan ${job.id} at ${where}${deliveryId ? ` from delivery ${deliveryId}` : ""}`);

      const repo = await findRepoByIdInternal(repoId);
      if (!repo) {
        console.warn(`[worker] repo ${repoId} vanished before its scan ran — skipping`);
        return;
      }

      const octokit = await getGithubApp().getInstallationOctokit(githubInstallationId);

      if (pullRequestNumber) {
        // Preview path: read the PR's head commit, analyse it, report on
        // the PR, persist nothing. See previewScanAtCommit() for why.
        const preview = await previewScanAtCommit(octokit, repo, commitSha);
        const analysis = await analyzePreviewDrift(preview);
        const result = await reportDriftOnPullRequest(
          octokit,
          repo,
          pullRequestNumber,
          commitSha,
          analysis
        );
        console.log(
          `[worker] reported ${result.findingCount} finding(s) on ${repo.owner}/${repo.name}#${pullRequestNumber} ` +
            `(${result.breakingCount} breaking, ${analysis.semanticChecksRun} semantic check(s)` +
            `${analysis.semanticChecksSkipped > 0 ? `, ${analysis.semanticChecksSkipped} skipped at the ceiling` : ""}) ` +
            `→ ${result.commentUrl}`
        );
        return;
      }

      await scanRepoAtCommit(octokit, repo, commitSha);
    },
    {
      connection,
      // Lower than the drift check's: each scan is a burst of GitHub API
      // calls, and the secondary rate limit punishes concurrency harder
      // than it punishes volume.
      concurrency: 2,
    }
  );

  const driftWorker = new Worker<DriftCheckJobData>(
    DRIFT_CHECK_QUEUE,
    async (job) => {
      console.log(`[worker] drift check ${job.id}: ${JSON.stringify(job.data)}`);
      await runDriftCheck(job.data);
    },
    {
      connection: createRedisConnection(),
      concurrency: 4, // a handful of LLM calls in flight at once, not unbounded
    }
  );

  for (const [label, worker] of [
    ["scan", scanWorker],
    ["drift", driftWorker],
  ] as const) {
    worker.on("completed", (job) => console.log(`[worker] ${label} job ${job.id} completed`));
    worker.on("failed", (job, err) => console.error(`[worker] ${label} job ${job?.id} failed:`, err));
  }

  console.log(
    `[worker] listening on "${REPO_SCAN_QUEUE}" and "${DRIFT_CHECK_QUEUE}" (LLM_PROVIDER=${env.LLM_PROVIDER})`
  );

  const shutdown = async (signal: string) => {
    console.log(`[worker] received ${signal}, shutting down gracefully`);
    await Promise.allSettled([scanWorker.close(), driftWorker.close()]);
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
