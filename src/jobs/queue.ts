import { Queue } from "bullmq";
import { createRedisConnection } from "../config/redis.js";

export const DRIFT_CHECK_QUEUE = "drift-check";
export const REPO_SCAN_QUEUE = "repo-scan";

export interface RepoScanJobData {
  repoId: string;
  /** Needed to mint an installation-scoped Octokit inside the worker. */
  githubInstallationId: number;
  commitSha: string;
  /** Set when the scan came from a PR rather than a push to the default branch. */
  pullRequestNumber?: number;
  /** X-GitHub-Delivery, carried through purely so logs can join a scan back to its webhook. */
  deliveryId?: string;
}

export interface DriftCheckJobData {
  repoId: string;
  commitSha: string;
  /** Set when the scan was triggered by a PR rather than a push to the default branch. */
  pullRequestNumber?: number;
}

/**
 * Producer-side queue handle. The Phase 1 ingestion service enqueues a
 * job here after every scan; the Phase 2 worker (src/jobs/worker.ts)
 * consumes it and does the actual structural + semantic drift analysis.
 * Kept as a lazily-created singleton so importing this module doesn't
 * require Redis to be reachable at import time (only at enqueue time).
 */
const DEFAULT_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: "exponential" as const, delay: 5_000 },
  removeOnComplete: { count: 500 },
  removeOnFail: { count: 500 },
};

let driftQueue: Queue<DriftCheckJobData> | null = null;
let scanQueue: Queue<RepoScanJobData> | null = null;

export function getDriftCheckQueue(): Queue<DriftCheckJobData> {
  if (!driftQueue) {
    driftQueue = new Queue<DriftCheckJobData>(DRIFT_CHECK_QUEUE, {
      connection: createRedisConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return driftQueue;
}

export function getRepoScanQueue(): Queue<RepoScanJobData> {
  if (!scanQueue) {
    scanQueue = new Queue<RepoScanJobData>(REPO_SCAN_QUEUE, {
      connection: createRedisConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return scanQueue;
}

export async function enqueueDriftCheck(data: DriftCheckJobData): Promise<void> {
  // Dedup key: never queue more than one pending check per repo+commit.
  const jobId = `${data.repoId}:${data.commitSha}${data.pullRequestNumber ? `:pr${data.pullRequestNumber}` : ""}`;
  await getDriftCheckQueue().add("check", data, { jobId });
}

/**
 * Hands a repo scan to the worker instead of running it in the webhook
 * request. The scan walks the git tree, fetches every doc blob, writes
 * to Mongo and Postgres and calls out to Ollama for embeddings — tens of
 * seconds on a real repo, against a delivery window GitHub closes after
 * ten. Doing it inline meant the response never arrived in time, the
 * delivery was marked failed, and since `markScanned` is the last
 * statement, the redelivery started the whole scan again from nothing.
 *
 * The jobId doubles as the idempotency key: GitHub redelivers freely,
 * and BullMQ drops an add() whose jobId already exists, so a duplicate
 * delivery for the same commit is a no-op rather than a second full scan.
 */
export async function enqueueRepoScan(data: RepoScanJobData): Promise<void> {
  const jobId = `scan:${data.repoId}:${data.commitSha}${data.pullRequestNumber ? `:pr${data.pullRequestNumber}` : ""}`;
  await getRepoScanQueue().add("scan", data, { jobId });
}
