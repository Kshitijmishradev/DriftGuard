import type { Octokit } from "@octokit/core";
import type { RepoRow } from "../repositories/repos.js";
import type { PreviewAnalysis, PreviewFinding } from "./driftDetection.js";

/**
 * Phase 5: reports drift back onto the pull request that caused it.
 *
 * The whole point of DriftGuard is to catch documentation drift before
 * it lands, and a dashboard nobody opens can't do that — the finding has
 * to arrive where the decision is being made. So this posts two things:
 * a comment enumerating what drifted, and a commit status that a branch
 * protection rule can be pointed at.
 *
 * Findings come from analyzePreviewDrift(), which reads the PR's head
 * commit without persisting any of it, so nothing here can affect what
 * the default branch says.
 */

/**
 * Identifies our own comment so repeated pushes edit one comment instead
 * of burying the conversation. Invisible in rendered markdown.
 */
const COMMENT_MARKER = "<!-- driftguard:report -->";

const STATUS_CONTEXT = "driftguard/docs";

export interface PrReportResult {
  commentUrl: string;
  findingCount: number;
  breakingCount: number;
}

export async function reportDriftOnPullRequest(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  pullRequestNumber: number,
  headSha: string,
  analysis: PreviewAnalysis
): Promise<PrReportResult> {
  const { findings } = analysis;
  const body = renderComment(analysis, headSha);
  const commentUrl = await upsertComment(octokit, repo, pullRequestNumber, body);

  const breakingCount = findings.filter((f) => f.severity === "breaking").length;

  await setCommitStatus(octokit, repo, headSha, findings, breakingCount, commentUrl);

  return { commentUrl, findingCount: findings.length, breakingCount };
}

/**
 * Edits our existing comment when there is one. A PR that gets pushed to
 * five times should end with one accurate comment, not five stale ones —
 * and the edit history stays available on the comment itself for anyone
 * who wants to see how it changed.
 */
async function upsertComment(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  pullRequestNumber: number,
  body: string
): Promise<string> {
  const existing = await findOwnComment(octokit, repo, pullRequestNumber);

  if (existing) {
    const { data } = await octokit.request(
      "PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}",
      { owner: repo.owner, repo: repo.name, comment_id: existing, body }
    );
    return data.html_url;
  }

  const { data } = await octokit.request(
    "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
    { owner: repo.owner, repo: repo.name, issue_number: pullRequestNumber, body }
  );
  return data.html_url;
}

async function findOwnComment(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  pullRequestNumber: number
): Promise<number | null> {
  // Paginated deliberately: a long-running PR can accumulate well past
  // one page of comments, and our marker is usually on the earliest one.
  for (let page = 1; page <= 10; page++) {
    const { data } = await octokit.request(
      "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
      { owner: repo.owner, repo: repo.name, issue_number: pullRequestNumber, per_page: 100, page }
    );
    const match = data.find((c: { body?: string; id: number }) => c.body?.includes(COMMENT_MARKER));
    if (match) return match.id;
    if (data.length < 100) return null;
  }
  return null;
}

/**
 * A commit status rather than a review: statuses are what branch
 * protection rules consume, so a team that wants "docs must be current
 * to merge" can enforce it without DriftGuard needing write access to
 * anything else.
 *
 * Only `breaking` findings fail the check. A `minor` mismatch is worth
 * saying out loud and not worth blocking a merge over — a bot that
 * blocks on nits gets switched off.
 */
async function setCommitStatus(
  octokit: InstanceType<typeof Octokit>,
  repo: RepoRow,
  headSha: string,
  findings: PreviewFinding[],
  breakingCount: number,
  targetUrl: string
): Promise<void> {
  const state = breakingCount > 0 ? "failure" : "success";

  const description =
    findings.length === 0
      ? "Docs match the spec"
      : breakingCount > 0
        ? `${breakingCount} breaking doc issue${breakingCount === 1 ? "" : "s"}`
        : `${findings.length} minor doc issue${findings.length === 1 ? "" : "s"}`;

  await octokit.request("POST /repos/{owner}/{repo}/statuses/{sha}", {
    owner: repo.owner,
    repo: repo.name,
    sha: headSha,
    state,
    context: STATUS_CONTEXT,
    // GitHub truncates past 140 characters and returns a validation
    // error on some endpoints rather than trimming, so trim here.
    description: description.slice(0, 140),
    target_url: targetUrl,
  });
}

export function renderComment(analysis: PreviewAnalysis, headSha: string): string {
  const { findings, semanticChecksSkipped } = analysis;
  const short = headSha.slice(0, 7);

  // Stated whenever checks were capped, in both the clean and the dirty
  // case. "No issues found" and "no issues found in the part I looked
  // at" are different claims, and only one of them is true here.
  const skippedNote =
    semanticChecksSkipped > 0
      ? `\n\n> ⚠️ ${count(semanticChecksSkipped, "endpoint/page pair")} went unchecked — this run hit its ` +
        `analysis ceiling, so treat the result as a floor, not a total.`
      : "";

  if (findings.length === 0) {
    return [
      COMMENT_MARKER,
      "### ✅ Documentation is in sync",
      "",
      `Every endpoint in the OpenAPI spec at \`${short}\` has documentation, and nothing in those docs contradicts it.` +
        skippedNote,
    ].join("\n");
  }

  const undocumented = findings.filter((f) => f.kind === "undocumented");
  const mismatches = findings.filter((f) => f.kind === "semantic_mismatch");
  const breaking = findings.filter((f) => f.severity === "breaking").length;

  const lines: string[] = [
    COMMENT_MARKER,
    `### ${breaking > 0 ? "⚠️" : "📝"} Documentation drift detected`,
    "",
    `${count(findings.length, "issue")} at \`${short}\`` +
      (breaking > 0 ? ` — ${breaking} of them breaking.` : ".") +
      skippedNote,
    "",
  ];

  if (undocumented.length > 0) {
    lines.push(`#### Undocumented endpoints (${undocumented.length})`, "");
    lines.push("These exist in the spec, but no documentation page describes them.", "");
    for (const f of undocumented) {
      lines.push(`- \`${f.method.toUpperCase()} ${f.path}\``);
    }
    lines.push("");
  }

  if (mismatches.length > 0) {
    lines.push(`#### Docs that contradict the spec (${mismatches.length})`, "");
    for (const f of mismatches) {
      lines.push(
        `<details><summary><code>${f.method.toUpperCase()} ${f.path}</code> — ` +
          `${f.filePath ?? "unknown page"} ${f.severity === "breaking" ? "(breaking)" : "(minor)"}` +
          `</summary>`,
        "",
        f.summary,
        ""
      );
      if (f.suggestedFix) {
        lines.push("**Suggested wording**", "", "```markdown", f.suggestedFix, "```", "");
      }
      lines.push("</details>", "");
    }
  }

  lines.push(
    "---",
    "",
    "<sub>Only breaking issues fail the check. This comment is rewritten on each push, " +
      "and nothing here has been written to DriftGuard's record of the default branch.</sub>"
  );

  return lines.join("\n");
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
