/**
 * Phase 6: runs DriftGuard against real public repositories and writes
 * up what it found.
 *
 * The point is to produce evidence rather than a demo. Everything up to
 * here proves the system *runs*; this is what tells you whether the
 * thing it detects actually exists in the wild, and how often.
 *
 * Two properties matter for that evidence to be worth anything:
 *
 *   1. **It runs the real analyser.** previewScanAtCommit() and
 *      analyzePreviewDrift() are the exact functions the PR bot uses.
 *      There is no case-study-specific detection path that could be
 *      tuned, consciously or not, to produce a flattering number.
 *   2. **It writes nothing.** The preview path exists because PR scans
 *      must not overwrite default-branch state; the same property means
 *      this can be pointed at any public repo without a GitHub App, an
 *      installation, or a row in anyone's database.
 *
 * Usage:
 *   npm run case-study -- grafana/grafana gitea/gitea
 *   npm run case-study -- owner/repo --semantic 25 --out reports/study.md
 *   npm run case-study -- owner/repo --structural-only
 *
 * Set GITHUB_TOKEN in .env first. Unauthenticated GitHub allows 60
 * requests an hour, and a single repo's doc tree can spend that.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Octokit } from "@octokit/core";
import { env } from "../src/config/env.js";
import { previewScanAtCommit } from "../src/services/scan.js";
import { analyzePreviewDrift, type PreviewAnalysis } from "../src/services/driftDetection.js";
import type { RepoRow } from "../src/repositories/repos.js";

interface Target {
  owner: string;
  name: string;
}

interface Result {
  slug: string;
  defaultBranch: string;
  commitSha: string;
  specPath: string | null;
  docPageCount: number;
  analysis: PreviewAnalysis;
  elapsedMs: number;
  error?: string;
}

async function main() {
  const { targets, semanticBudget, outPath, structuralOnly } = parseArgs(process.argv.slice(2));

  if (targets.length === 0) {
    console.error(
      "usage: npm run case-study -- <owner/repo> [more...] [--semantic N] [--structural-only] [--out FILE]"
    );
    process.exitCode = 2;
    return;
  }

  if (!env.GITHUB_TOKEN) {
    console.warn(
      "[case-study] no GITHUB_TOKEN set — GitHub allows 60 unauthenticated requests/hour, " +
        "which one repo's file tree can exhaust. Expect 403s.\n"
    );
  }

  const octokit = new Octokit({ auth: env.GITHUB_TOKEN });
  const results: Result[] = [];

  for (const target of targets) {
    const slug = `${target.owner}/${target.name}`;
    console.log(`\n[case-study] ${slug}`);
    const startedAt = Date.now();

    try {
      const { defaultBranch, commitSha } = await resolveHead(octokit, target);
      console.log(`  default branch ${defaultBranch} @ ${commitSha.slice(0, 7)}`);

      // A synthetic repo row. The preview path only reads owner, name,
      // docs_glob and openapi_spec_path — it has no reason to know
      // whether the repo was ever registered, which is exactly what
      // makes this possible without a GitHub App.
      const repo = syntheticRepo(target);

      const preview = await previewScanAtCommit(octokit, repo, commitSha);

      if (!preview.specPath) {
        results.push({
          slug, defaultBranch, commitSha,
          specPath: null,
          docPageCount: preview.docPages.length,
          analysis: emptyAnalysis(),
          elapsedMs: Date.now() - startedAt,
          error: "no OpenAPI spec found at any known path",
        });
        console.log("  no OpenAPI spec found — skipping");
        continue;
      }

      const analysis = await analyzePreviewDrift(preview, {
        maxSemanticChecks: structuralOnly ? 0 : semanticBudget,
      });

      results.push({
        slug, defaultBranch, commitSha,
        specPath: preview.specPath,
        docPageCount: preview.docPages.length,
        analysis,
        elapsedMs: Date.now() - startedAt,
      });

      const undocumented = analysis.findings.filter((f) => f.kind === "undocumented").length;
      const mismatches = analysis.findings.length - undocumented;
      console.log(
        `  ${analysis.endpointsAnalyzed} endpoint(s), ${preview.docPages.length} doc page(s) → ` +
          `${undocumented} undocumented, ${mismatches} contradiction(s), ` +
          `${analysis.semanticChecksRun} semantic check(s) run`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(`  failed: ${message}`);
      results.push({
        slug, defaultBranch: "?", commitSha: "?",
        specPath: null, docPageCount: 0,
        analysis: emptyAnalysis(),
        elapsedMs: Date.now() - startedAt,
        error: message,
      });
    }
  }

  const markdown = renderReport(results, { semanticBudget, structuralOnly });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, markdown, "utf8");

  console.log(`\n[case-study] wrote ${outPath}\n`);
  console.log(summaryLine(results));
}

async function resolveHead(
  octokit: Octokit,
  target: Target
): Promise<{ defaultBranch: string; commitSha: string }> {
  const { data: repo } = await octokit.request("GET /repos/{owner}/{repo}", {
    owner: target.owner,
    repo: target.name,
  });
  const { data: branch } = await octokit.request("GET /repos/{owner}/{repo}/branches/{branch}", {
    owner: target.owner,
    repo: target.name,
    branch: repo.default_branch,
  });
  return { defaultBranch: repo.default_branch, commitSha: branch.commit.sha };
}

function syntheticRepo(target: Target): RepoRow {
  return {
    id: "00000000-0000-0000-0000-000000000000",
    installation_id: "00000000-0000-0000-0000-000000000000",
    github_repo_id: "0",
    owner: target.owner,
    name: target.name,
    default_branch: "main",
    openapi_spec_path: null, // force the probe, since we don't know where it lives
    docs_glob: "docs/**/*.{md,mdx}",
    is_active: true,
    last_scanned_sha: null,
  };
}

function emptyAnalysis(): PreviewAnalysis {
  return { findings: [], endpointsAnalyzed: 0, semanticChecksRun: 0, semanticChecksSkipped: 0 };
}

function renderReport(
  results: Result[],
  opts: { semanticBudget: number; structuralOnly: boolean }
): string {
  const analyzed = results.filter((r) => !r.error);

  const totals = analyzed.reduce(
    (acc, r) => {
      const undocumented = r.analysis.findings.filter((f) => f.kind === "undocumented").length;
      return {
        endpoints: acc.endpoints + r.analysis.endpointsAnalyzed,
        docPages: acc.docPages + r.docPageCount,
        undocumented: acc.undocumented + undocumented,
        mismatches: acc.mismatches + (r.analysis.findings.length - undocumented),
        semanticRun: acc.semanticRun + r.analysis.semanticChecksRun,
        semanticSkipped: acc.semanticSkipped + r.analysis.semanticChecksSkipped,
      };
    },
    { endpoints: 0, docPages: 0, undocumented: 0, mismatches: 0, semanticRun: 0, semanticSkipped: 0 }
  );

  const undocumentedRate =
    totals.endpoints > 0 ? ((totals.undocumented / totals.endpoints) * 100).toFixed(1) : "0.0";

  const lines: string[] = [
    "# DriftGuard case study",
    "",
    `Generated by \`npm run case-study\` against ${results.length} public ` +
      `${results.length === 1 ? "repository" : "repositories"}. ` +
      `Semantic verdicts came from \`${env.LLM_PROVIDER}\`` +
      (env.LLM_PROVIDER === "ollama" ? ` (\`${env.OLLAMA_MODEL}\`)` : ` (\`${env.ANTHROPIC_MODEL}\`)`) +
      ".",
    "",
    "This runs the same `previewScanAtCommit()` and `analyzePreviewDrift()` the PR",
    "bot uses — there is no separate detection path here — and persists nothing.",
    "",
    "## Headline",
    "",
    `| | |`,
    `|---|---|`,
    `| Repositories analysed | ${analyzed.length} of ${results.length} |`,
    `| Endpoints found | ${totals.endpoints} |`,
    `| Doc pages read | ${totals.docPages} |`,
    `| **Undocumented endpoints** | **${totals.undocumented}** (${undocumentedRate}% of all endpoints) |`,
    `| Docs contradicting the spec | ${totals.mismatches} |`,
    `| Semantic checks run | ${totals.semanticRun}${totals.semanticSkipped > 0 ? ` (${totals.semanticSkipped} skipped at the ceiling)` : ""} |`,
    "",
  ];

  if (totals.semanticSkipped > 0) {
    lines.push(
      `> The semantic ceiling was ${opts.semanticBudget} checks per repository, and ` +
        `${totals.semanticSkipped} eligible endpoint/page pairs went unexamined. ` +
        `The contradiction count is therefore a floor, not a total. ` +
        `Raise it with \`--semantic N\`.`,
      ""
    );
  }

  if (opts.structuralOnly) {
    lines.push(
      "> Run with `--structural-only`: no LLM was consulted, so the contradiction " +
        "count is zero by construction and says nothing about the docs' accuracy.",
      ""
    );
  }

  lines.push("## Per repository", "", "| Repository | Endpoints | Doc pages | Undocumented | Contradictions | Spec |", "|---|---:|---:|---:|---:|---|");

  for (const r of results) {
    if (r.error) {
      lines.push(`| \`${r.slug}\` | — | — | — | — | _${r.error}_ |`);
      continue;
    }
    const undocumented = r.analysis.findings.filter((f) => f.kind === "undocumented").length;
    lines.push(
      `| \`${r.slug}\` | ${r.analysis.endpointsAnalyzed} | ${r.docPageCount} | ` +
        `${undocumented} | ${r.analysis.findings.length - undocumented} | \`${r.specPath}\` |`
    );
  }

  lines.push("", "## Findings", "");

  for (const r of analyzed) {
    if (r.analysis.findings.length === 0) {
      lines.push(`### \`${r.slug}\``, "", "No drift detected.", "");
      continue;
    }

    lines.push(
      `### \`${r.slug}\``,
      "",
      `\`${r.specPath}\` at \`${r.commitSha.slice(0, 7)}\` on \`${r.defaultBranch}\`, ` +
        `analysed in ${(r.elapsedMs / 1000).toFixed(1)}s.`,
      ""
    );

    const undocumented = r.analysis.findings.filter((f) => f.kind === "undocumented");
    if (undocumented.length > 0) {
      lines.push(`**Undocumented endpoints (${undocumented.length})**`, "");
      // Capped: a repo with 200 undocumented endpoints produces a report
      // nobody scrolls through, and the count above is the finding.
      for (const f of undocumented.slice(0, 25)) {
        lines.push(`- \`${f.method.toUpperCase()} ${f.path}\``);
      }
      if (undocumented.length > 25) {
        lines.push(`- _…and ${undocumented.length - 25} more_`);
      }
      lines.push("");
    }

    const mismatches = r.analysis.findings.filter((f) => f.kind === "semantic_mismatch");
    if (mismatches.length > 0) {
      lines.push(`**Docs contradicting the spec (${mismatches.length})**`, "");
      for (const f of mismatches) {
        lines.push(
          `- \`${f.method.toUpperCase()} ${f.path}\` — ${f.filePath} ` +
            `(${f.severity}): ${f.summary}`
        );
      }
      lines.push("");
    }
  }

  lines.push(
    "## Caveats",
    "",
    "- Endpoint/doc matching is a heuristic: a path mentioned on a line naming an",
    "  HTTP method counts only for that method, and prose naming no method counts",
    "  for any. Docs that describe an endpoint without ever writing its path — a",
    "  generated reference table, say — read as undocumented here.",
    "- Only `docs/**/*.{md,mdx}` is read. Repositories documenting their API",
    "  elsewhere will look worse than they are.",
    "- Semantic verdicts are one model's opinion, and smaller local models produce",
    "  false positives. Spot-check before quoting any individual contradiction.",
    ""
  );

  return lines.join("\n");
}

function summaryLine(results: Result[]): string {
  const analyzed = results.filter((r) => !r.error);
  const endpoints = analyzed.reduce((n, r) => n + r.analysis.endpointsAnalyzed, 0);
  const undocumented = analyzed.reduce(
    (n, r) => n + r.analysis.findings.filter((f) => f.kind === "undocumented").length,
    0
  );
  const rate = endpoints > 0 ? ((undocumented / endpoints) * 100).toFixed(1) : "0.0";
  return `  ${analyzed.length}/${results.length} repos · ${endpoints} endpoints · ${undocumented} undocumented (${rate}%)`;
}

function parseArgs(argv: string[]) {
  const targets: Target[] = [];
  let semanticBudget = 25;
  let outPath = "case-study.md";
  let structuralOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--semantic") {
      semanticBudget = Number(argv[++i]);
      continue;
    }
    if (arg === "--out") {
      outPath = argv[++i];
      continue;
    }
    if (arg === "--structural-only") {
      structuralOnly = true;
      continue;
    }
    if (arg.startsWith("--")) continue;

    const [owner, name] = arg.split("/");
    if (owner && name) targets.push({ owner, name });
    else console.warn(`[case-study] ignoring "${arg}" — expected owner/repo`);
  }

  return { targets, semanticBudget, outPath, structuralOnly };
}

// Same entrypoint guard as the other scripts: importing this module must
// not kick off a study as a side effect.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[case-study] FAILED:", err);
    process.exitCode = 1;
  });
}
