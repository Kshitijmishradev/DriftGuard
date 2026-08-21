/**
 * Proves that drift-event resolution and dedup are scoped to the right
 * rows — against a real Postgres, because the bug class here is "this
 * statement touches more rows than intended", which no amount of mocking
 * can catch.
 *
 * Guards the shape neither the unit tests nor the seed fixture reach:
 * ONE endpoint referenced by TWO doc pages, one accurate and one not.
 * Two bugs lived here, and both were invisible until a second page
 * existed:
 *
 *   - Resolution keyed on endpoint_id alone, so verifying page A clean
 *     also closed page B's still-valid mismatch. needsSemanticCheck()
 *     then skipped B (nothing about it had changed), so real drift
 *     disappeared permanently.
 *   - Dedup keyed on endpoint_id alone, so B's open event suppressed A's
 *     genuine one — it was never recorded at all.
 *
 * Each assertion has a companion check running the OLD query, so this
 * also documents what the previous behaviour was. If someone reverts the
 * scoping, those companions are what start failing.
 *
 * Usage: npm run smoke:drift        (requires Postgres + migrations)
 */
import { pgPool } from "../src/db/postgres.js";
import {
  createDriftEvent,
  hasOpenSemanticDriftEvent,
  hasOpenDriftEvent,
  resolveStaleDriftEvents,
} from "../src/repositories/driftEvents.js";
import { DRIFT_SUMMARY_PREFIXES } from "../src/services/docMatching.js";

const SEMANTIC = DRIFT_SUMMARY_PREFIXES.semanticMismatch;
const UNDOCUMENTED = DRIFT_SUMMARY_PREFIXES.undocumented;

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "✓" : "✗ FAIL"} ${label}${ok ? "" : `  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
}

async function statusOf(id: string): Promise<string> {
  const { rows } = await pgPool.query("SELECT status FROM drift_events WHERE id = $1", [id]);
  return rows[0]?.status;
}

async function main() {
  const n = Math.floor(Number(process.env.FIXTURE_SEED ?? "1") * 1000) + Date.now() % 100000;

  const { rows: [user] } = await pgPool.query(
    "INSERT INTO users (github_id, username) VALUES ($1,$2) RETURNING *", [900000 + n, `d56-${n}`]
  );
  const { rows: [inst] } = await pgPool.query(
    `INSERT INTO installations (github_installation_id, account_login, account_type, installed_by_user_id)
     VALUES ($1,$2,'Organization',$3) RETURNING *`, [910000 + n, `org-${n}`, user.id]
  );
  const { rows: [repo] } = await pgPool.query(
    `INSERT INTO repos (installation_id, github_repo_id, owner, name) VALUES ($1,$2,$3,$4) RETURNING *`,
    [inst.id, 920000 + n, `org-${n}`, `repo-${n}`]
  );
  const { rows: [endpoint] } = await pgPool.query(
    `INSERT INTO api_endpoints (repo_id, method, path, spec_hash) VALUES ($1,'get','/v1/widgets','h') RETURNING *`,
    [repo.id]
  );
  const { rows: [docA] } = await pgPool.query(
    `INSERT INTO doc_pages (repo_id, file_path, content_hash) VALUES ($1,'docs/a.mdx','ha') RETURNING *`, [repo.id]
  );
  const { rows: [docB] } = await pgPool.query(
    `INSERT INTO doc_pages (repo_id, file_path, content_hash) VALUES ($1,'docs/b.mdx','hb') RETURNING *`, [repo.id]
  );

  // docs/b.mdx is genuinely wrong about this endpoint.
  const eventB = await createDriftEvent({
    repoId: repo.id, endpointId: endpoint.id, docPageId: docB.id,
    severity: "breaking", summary: `${SEMANTIC} docs/b.mdx — claims a numeric id`, commitSha: "c0ffee",
  });

  console.log("\nD5 — a clean verdict on docs/a.mdx must NOT close docs/b.mdx's event");
  const resolved = await resolveStaleDriftEvents({
    endpointId: endpoint.id, summaryPrefix: SEMANTIC, docPageId: docA.id,
  });
  check("resolved 0 events (a has none of its own)", resolved, 0);
  check("docs/b.mdx event is still open", await statusOf(eventB.id), "open");

  // What the pre-fix statement did — same call minus the doc_page_id predicate.
  const { rowCount: wouldHaveClosed } = await pgPool.query(
    `SELECT 1 FROM drift_events WHERE endpoint_id = $1 AND status = 'open' AND summary LIKE $2`,
    [endpoint.id, `${SEMANTIC}%`]
  );
  check("...whereas the old endpoint-wide query would have closed it", wouldHaveClosed, 1);

  console.log("\nD6 — docs/a.mdx must be free to raise its own event");
  check("scoped dedup says a has no open event", await hasOpenSemanticDriftEvent(endpoint.id, docA.id, SEMANTIC), false);
  check("scoped dedup still sees b's open event", await hasOpenSemanticDriftEvent(endpoint.id, docB.id, SEMANTIC), true);
  check("...whereas the old endpoint-wide check suppressed a", await hasOpenDriftEvent(endpoint.id, SEMANTIC), true);

  const eventA = await createDriftEvent({
    repoId: repo.id, endpointId: endpoint.id, docPageId: docA.id,
    severity: "minor", summary: `${SEMANTIC} docs/a.mdx — missing the limit param`, commitSha: "c0ffee",
  });
  check("both pages now have their own open event", [await statusOf(eventA.id), await statusOf(eventB.id)], ["open", "open"]);

  console.log("\nD5b — resolving a's page closes only a's event");
  check("resolved exactly 1", await resolveStaleDriftEvents({ endpointId: endpoint.id, summaryPrefix: SEMANTIC, docPageId: docA.id }), 1);
  check("a resolved, b still open", [await statusOf(eventA.id), await statusOf(eventB.id)], ["resolved", "open"]);

  console.log("\nRegression — structural drift is still endpoint-wide (docPageId: null)");
  const structural = await createDriftEvent({
    repoId: repo.id, endpointId: endpoint.id, docPageId: null,
    severity: "breaking", summary: `${UNDOCUMENTED} POST /v1/widgets has no matching documentation page.`, commitSha: "c0ffee",
  });
  check("closes the page-less structural event", await resolveStaleDriftEvents({ endpointId: endpoint.id, summaryPrefix: UNDOCUMENTED, docPageId: null }), 1);
  check("structural resolved", await statusOf(structural.id), "resolved");
  check("semantic event on b untouched by the structural close", await statusOf(eventB.id), "open");

  console.log(failures === 0 ? "\nALL CHECKS PASSED\n" : `\n${failures} CHECK(S) FAILED\n`);
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => pgPool.end());
