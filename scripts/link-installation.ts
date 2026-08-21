/**
 * Ops escape hatch: attach a GitHub App installation to a DriftGuard
 * user after the fact.
 *
 * Normally this link is recorded automatically — the installation
 * webhook's `sender` is the person who clicked "Install", and
 * services/ingestion.ts turns that into `installations.installed_by_user_id`.
 * That link is what every scoped query joins through, so an installation
 * with no owner is invisible to both the REST API and the MCP server.
 *
 * You need this script when that automatic path didn't happen:
 *   - installations created before ownership tracking existed
 *   - a webhook whose sender didn't resolve to a user
 *   - local dev, where you seeded data by hand rather than via GitHub
 *
 * Usage:
 *   npm run link-installation                                  # list unowned installations
 *   npm run link-installation -- --installation 12345678 --username kshitij
 */
import { pgPool } from "../src/db/postgres.js";
import { findUserByGithubId, upsertUser } from "../src/repositories/users.js";
import { setInstallationOwner, listUnownedInstallations } from "../src/repositories/installations.js";
import { syntheticGithubId } from "../src/lib/syntheticGithubId.js";

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!flag?.startsWith("--")) continue;
    args[flag.slice(2)] = argv[i + 1] ?? "";
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.installation || !args.username) {
    const unowned = await listUnownedInstallations();
    if (unowned.length === 0) {
      console.log("[link-installation] every installation already has an owner.");
    } else {
      console.log("[link-installation] installations with no owner:\n");
      for (const inst of unowned) {
        console.log(`  ${inst.github_installation_id}  ${inst.account_login} (${inst.account_type})`);
      }
    }
    console.log("\nUsage: npm run link-installation -- --installation <github_installation_id> --username <name>");
    return;
  }

  const githubId = args["github-id"] ? Number(args["github-id"]) : syntheticGithubId(args.username);
  const user = (await findUserByGithubId(githubId)) ?? (await upsertUser({ githubId, username: args.username }));

  const linked = await setInstallationOwner(Number(args.installation), user.id);
  if (!linked) {
    console.error(`[link-installation] no installation with github_installation_id=${args.installation}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `[link-installation] ${linked.account_login} (installation ${linked.github_installation_id}) -> ${user.username} (${user.id})`
  );
}

main()
  .catch((err) => {
    console.error("[link-installation] FAILED:", err);
    process.exitCode = 1;
  })
  // Always close the pool, including on failure: `pg` keeps idle sockets
  // referenced, so a script that only ends the pool on the success path
  // hangs forever instead of exiting non-zero — which in CI is a stuck
  // job rather than a failed one.
  .finally(() => pgPool.end());
