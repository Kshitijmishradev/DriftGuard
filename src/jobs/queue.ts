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

/**
 * Builds the job id that doubles as the idempotency key.
 *
 * Separated out and exported purely so it can be unit-tested, because
 * getting it wrong is invisible until a real webhook arrives. The first
 * version joined the parts with `:` — which BullMQ rejects outright
 * (`Custom Id cannot contain :`, it reserves the colon for its own Redis
 * key namespacing). Nothing caught it for two phases: seed:demo calls
 * runDriftCheck() directly and the smoke suites drive the repository
 * layer, so no test ever put a job on a real queue. It surfaced on the
 * first genuine pull_request delivery, as a 500.
 *
 * Underscore is safe, and the parts have fixed shapes (uuid, hex sha,
 * integer) so there is no ambiguity from the separator appearing inside
 * a component.
 */
export function buildJobId(
  prefix: string,
  data: { repoId: string; commitSha: string; pullRequestNumber?: number }
): string {
  const pr = data.pullRequestNumber ? `_pr${data.pullRequestNumber}` : "";
  return `${prefix}_${data.repoId}_${data.commitSha}${pr}`;
}

export async function enqueueDriftCheck(data: DriftCheckJobData): Promise<void> {
  // Dedup key: never queue more than one pending check per repo+commit.
  await getDriftCheckQueue().add("check", data, { jobId: buildJobId("check", data) });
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
  await getRepoScanQueue().add("scan", data, { jobId: buildJobId("scan", data) });
}
