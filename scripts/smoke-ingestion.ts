/**
 * Proves the repository-layer half of the webhook ingestion fixes,
 * against a real Postgres — because all three failures were about what
 * the database does under constraint pressure, which mocks cannot show.
 *
 *   D1  A repo's default_branch was written once as the placeholder
 *       "main" and never corrected, because ensureRepoRegistered()
 *       returned early whenever the row already existed. A repo whose
 *       real default branch was `master` therefore compared 'master'
 *       against 'main' on every push and silently never scanned.
 *
 *   D2  `repos` declares TWO unique constraints — github_repo_id, and
 *       (owner, name) — but the upsert named only the first as its
 *       conflict target, so reusing an owner/name pair under a new repo
 *       id raised a duplicate-key error instead of reconciling.
 *
 *   D10 A repo first seen via push got an installation row with
 *       account_login "unknown" and no installed_by_user_id at all. Every
 *       user-facing query joins through installed_by_user_id, so that
 *       repo was invisible to its own owner forever — GitHub sends
 *       installation.created exactly once and never resends it.
 *
 * Usage: npm run smoke:ingestion        (requires Postgres + migrations)
 */
import { pgPool } from "../src/db/postgres.js";
import { upsertRepo, listReposForUser } from "../src/repositories/repos.js";
import { upsertInstallation } from "../src/repositories/installations.js";
import { upsertUser } from "../src/repositories/users.js";

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(
    `  ${ok ? "✓" : "✗ FAIL"} ${label}` +
      (ok ? "" : `  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`)
  );
}

async function main() {
  const n = Date.now() % 1_000_000;
  const owner = `org-${n}`;

  const user = await upsertUser({ githubId: 700_000 + n, username: `user-${n}` });
  const installation = await upsertInstallation({
    githubInstallationId: 710_000 + n,
    accountLogin: owner,
    accountType: "Organization",
    installedByUserId: user.id,
  });

  console.log("\nD1 — default_branch is corrected once the real one is known");
  const placeholder = await upsertRepo({
    installationId: installation.id,
    githubRepoId: 720_000 + n,
    owner,
    name: "api",
    defaultBranch: "main", // what installation.created can supply
  });
  check("starts on the placeholder", placeholder.default_branch, "main");

  const corrected = await upsertRepo({
    installationId: installation.id,
    githubRepoId: 720_000 + n,
    owner,
    name: "api",
    defaultBranch: "master", // what the first push actually reports
  });
  check("corrected by the next event", corrected.default_branch, "master");
  check("and it is the same row, not a second one", corrected.id, placeholder.id);

  console.log("\nD2 — both unique constraints are reconciled, not just one");
  const renamed = await upsertRepo({
    installationId: installation.id,
    githubRepoId: 720_000 + n, // same repo id
    owner,
    name: "api-renamed", // GitHub kept the id and changed the name
    defaultBranch: "master",
  });
  check("a rename updates in place", [renamed.id, renamed.name], [placeholder.id, "api-renamed"]);

  // The case that used to throw: the owner/name pair comes back under a
  // brand new repo id, which happens whenever a repo is deleted and
  // recreated. deactivateRepo() never deletes, so the stale row is still
  // sitting on the (owner, name) index.
  const stale = await upsertRepo({
    installationId: installation.id,
    githubRepoId: 730_000 + n,
    owner,
    name: "recreated",
    defaultBranch: "main",
  });
  let adopted;
  try {
    adopted = await upsertRepo({
      installationId: installation.id,
      githubRepoId: 740_000 + n, // NEW id, same owner/name
      owner,
      name: "recreated",
      defaultBranch: "main",
    });
    check("recreating a repo under a new id no longer collides", true, true);
  } catch (err) {
    failures++;
    console.log(`  ✗ FAIL recreating a repo under a new id still throws: ${(err as Error).message}`);
  }
  if (adopted) {
    check("it adopts the existing row rather than duplicating", adopted.id, stale.id);
    check("and now carries the new GitHub id", String(adopted.github_repo_id), String(740_000 + n));
  }

  const { rows: dupes } = await pgPool.query(
    "SELECT count(*)::int AS c FROM repos WHERE owner = $1 AND name = 'recreated'",
    [owner]
  );
  check("exactly one row holds that owner/name", dupes[0].c, 1);

  console.log("\nD10 — an ownerless installation hides its repos, and can reclaim them");
  const orphanOwner = `orphan-${n}`;
  const orphan = await upsertInstallation({
    githubInstallationId: 750_000 + n,
    accountLogin: "unknown", // what the old placeholder wrote
    accountType: "Organization",
    // no installedByUserId — the bug
  });
  const orphanRepo = await upsertRepo({
    installationId: orphan.id,
    githubRepoId: 760_000 + n,
    owner: orphanOwner,
    name: "invisible",
    defaultBranch: "main",
  });

  const before = await listReposForUser(user.id);
  check(
    "an ownerless repo is invisible to every user",
    before.some((r) => r.id === orphanRepo.id),
    false
  );

  // What ensureInstallation() now does on the next push: claim ownership
  // from the event's sender, and replace the "unknown" login.
  await upsertInstallation({
    githubInstallationId: 750_000 + n,
    accountLogin: orphanOwner,
    accountType: "Organization",
    installedByUserId: user.id,
  });

  const after = await listReposForUser(user.id);
  check(
    "claiming ownership makes it visible",
    after.some((r) => r.id === orphanRepo.id),
    true
  );

  const { rows: [reclaimed] } = await pgPool.query(
    "SELECT account_login FROM installations WHERE github_installation_id = $1",
    [750_000 + n]
  );
  check("and the placeholder login is replaced", reclaimed.account_login, orphanOwner);

  // COALESCE guard: a later sender-less event must not un-own it again.
  await upsertInstallation({
    githubInstallationId: 750_000 + n,
    accountLogin: orphanOwner,
    accountType: "Organization",
  });
  const stillOwned = await listReposForUser(user.id);
  check(
    "a later sender-less event does not erase ownership",
    stillOwned.some((r) => r.id === orphanRepo.id),
    true
  );

  console.log(failures === 0 ? "\nALL CHECKS PASSED\n" : `\n${failures} CHECK(S) FAILED\n`);
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pgPool.end());
