import { describe, expect, it } from "vitest";
import { buildJobId } from "./queue.js";

const REPO = "5d139c9e-d497-438a-9ee1-2951a7438acf";
const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

describe("buildJobId", () => {
  it("never contains a colon", () => {
    // The bug this file exists for. BullMQ reserves ':' for its own
    // Redis key namespacing and rejects any custom id containing one
    // with "Custom Id cannot contain :". The original separator was ':',
    // which nothing caught for two phases — seed:demo calls
    // runDriftCheck() directly and the smoke suites drive the repository
    // layer, so no test ever put a job on a real queue. It surfaced as a
    // 500 on the first genuine pull_request webhook.
    const ids = [
      buildJobId("scan", { repoId: REPO, commitSha: SHA }),
      buildJobId("scan", { repoId: REPO, commitSha: SHA, pullRequestNumber: 1 }),
      buildJobId("check", { repoId: REPO, commitSha: SHA }),
      buildJobId("check", { repoId: REPO, commitSha: SHA, pullRequestNumber: 42 }),
    ];
    for (const id of ids) {
      expect(id, id).not.toContain(":");
    }
  });

  it("is stable for the same input, so a redelivery is a no-op", () => {
    // GitHub redelivers freely. BullMQ drops an add() whose jobId
    // already exists, so a duplicate delivery must produce the same id
    // or it becomes a second full scan of the same commit.
    const a = buildJobId("scan", { repoId: REPO, commitSha: SHA });
    const b = buildJobId("scan", { repoId: REPO, commitSha: SHA });
    expect(a).toBe(b);
  });

  it("separates the two queues so a scan and a check never collide", () => {
    expect(buildJobId("scan", { repoId: REPO, commitSha: SHA })).not.toBe(
      buildJobId("check", { repoId: REPO, commitSha: SHA })
    );
  });

  it("distinguishes a pull request from a push at the same commit", () => {
    // A PR's head commit can also be pushed to a branch. They are
    // different work — one persists, one is a preview — so they must not
    // dedup against each other.
    const push = buildJobId("scan", { repoId: REPO, commitSha: SHA });
    const pr = buildJobId("scan", { repoId: REPO, commitSha: SHA, pullRequestNumber: 7 });
    expect(pr).not.toBe(push);
  });

  it("distinguishes two pull requests at the same commit", () => {
    const one = buildJobId("scan", { repoId: REPO, commitSha: SHA, pullRequestNumber: 1 });
    const two = buildJobId("scan", { repoId: REPO, commitSha: SHA, pullRequestNumber: 2 });
    expect(one).not.toBe(two);
  });

  it("uses only characters BullMQ accepts in a custom id", () => {
    const id = buildJobId("scan", { repoId: REPO, commitSha: SHA, pullRequestNumber: 12 });
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
