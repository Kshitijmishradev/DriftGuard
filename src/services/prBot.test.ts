import { describe, expect, it } from "vitest";
import { renderComment } from "./prBot.js";
import type { PreviewAnalysis, PreviewFinding } from "./driftDetection.js";

/** Wraps bare findings in the analysis envelope renderComment takes. */
const analysis = (findings: PreviewFinding[], semanticChecksSkipped = 0): PreviewAnalysis => ({
  findings,
  endpointsAnalyzed: findings.length,
  semanticChecksRun: findings.length,
  semanticChecksSkipped,
});

const SHA = "abc1234def5678";

const undocumented: PreviewFinding = {
  kind: "undocumented",
  method: "post",
  path: "/v1/widgets",
  severity: "breaking",
  summary: "POST /v1/widgets has no matching documentation page.",
};

const mismatch: PreviewFinding = {
  kind: "semantic_mismatch",
  method: "get",
  path: "/v1/widgets/{id}",
  filePath: "docs/widget-detail.mdx",
  severity: "breaking",
  summary: "The doc claims a numeric id; the spec requires a UUID.",
  suggestedFix: "`GET /v1/widgets/{id}` looks up one widget by its UUID.",
};

const minor: PreviewFinding = {
  kind: "semantic_mismatch",
  method: "get",
  path: "/v1/widgets",
  filePath: "docs/widgets-list.mdx",
  severity: "minor",
  summary: "The `limit` parameter isn't mentioned.",
};

describe("renderComment", () => {
  it("carries the marker so repeated pushes edit one comment instead of stacking", () => {
    // Without a stable marker the bot can't find its own previous
    // comment, and a PR pushed to five times ends up with five stale
    // reports burying the human conversation.
    for (const findings of [[], [undocumented]]) {
      expect(renderComment(analysis(findings), SHA)).toContain("<!-- driftguard:report -->");
    }
  });

  it("reports a clean bill when nothing drifted", () => {
    const body = renderComment(analysis([]), SHA);
    expect(body).toContain("Documentation is in sync");
    expect(body).toContain("abc1234");
    expect(body).not.toContain("Undocumented endpoints");
  });

  it("groups undocumented endpoints separately from contradictions", () => {
    const body = renderComment(analysis([undocumented, mismatch]), SHA);
    expect(body).toContain("Undocumented endpoints (1)");
    expect(body).toContain("Docs that contradict the spec (1)");
    expect(body).toContain("POST /v1/widgets");
    expect(body).toContain("docs/widget-detail.mdx");
  });

  it("counts breaking findings in the header, since only those fail the check", () => {
    const body = renderComment(analysis([undocumented, mismatch, minor]), SHA);
    expect(body).toContain("3 issues");
    expect(body).toContain("2 of them breaking");
  });

  it("says nothing about breaking findings when there are none", () => {
    const body = renderComment(analysis([minor]), SHA);
    expect(body).toContain("1 issue at");
    expect(body).not.toContain("breaking.");
  });

  it("includes a suggested fix only when the model produced one", () => {
    expect(renderComment(analysis([mismatch]), SHA)).toContain("Suggested wording");
    expect(renderComment(analysis([minor]), SHA)).not.toContain("Suggested wording");
  });

  it("marks each contradiction with its severity", () => {
    const body = renderComment(analysis([mismatch, minor]), SHA);
    expect(body).toContain("(breaking)");
    expect(body).toContain("(minor)");
  });

  it("says so when the analysis ceiling stopped it looking", () => {
    // Silence here would be a lie by omission: a capped run that found
    // nothing renders identically to a complete run that found nothing.
    const body = renderComment(analysis([undocumented], 12), SHA);
    expect(body).toContain("12 endpoint/page pairs went unchecked");
    expect(body).toContain("floor, not a total");
  });

  it("says so on a clean bill too, where the omission would mislead most", () => {
    const body = renderComment(analysis([], 5), SHA);
    expect(body).toContain("Documentation is in sync");
    expect(body).toContain("5 endpoint/page pairs went unchecked");
  });

  it("stays quiet about the ceiling when nothing was skipped", () => {
    expect(renderComment(analysis([undocumented], 0), SHA)).not.toContain("went unchecked");
    expect(renderComment(analysis([], 0), SHA)).not.toContain("went unchecked");
  });
});
