import { Queue } from "bullmq";
import { createRedisConnection } from "../config/redis.js";

export const DRIFT_CHECK_QUEUE = "drift-check";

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
let queue: Queue<DriftCheckJobData> | null = null;

export function getDriftCheckQueue(): Queue<DriftCheckJobData> {
  if (!queue) {
    queue = new Queue<DriftCheckJobData>(DRIFT_CHECK_QUEUE, {
      connection: createRedisConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 5_000 },
        removeOnComplete: { count: 500 },
        removeOnFail: { count: 500 },
      },
    });
  }
  return queue;
}

export async function enqueueDriftCheck(data: DriftCheckJobData): Promise<void> {
  // Dedup key: never queue more than one pending scan per repo+commit.
  const jobId = `${data.repoId}:${data.commitSha}`;
  await getDriftCheckQueue().add("check", data, { jobId });
}
