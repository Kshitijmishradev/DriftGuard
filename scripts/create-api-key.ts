/**
 * Bootstraps the very first API key for a user. There's no GitHub OAuth
 * login flow yet (see README's auth section), so there's no other way
 * to get an initial credential — everything under /api/api-keys is
 * itself behind requireApiKey, which is exactly the chicken-and-egg
 * this script exists to break. Run it once per person who needs
 * programmatic/MCP access; after that, POST /api/api-keys with an
 * existing key issues additional ones self-service.
 *
 * IMPORTANT: API responses are scoped to the repos whose installation
 * this user owns. For that to line up with a real GitHub App install,
 * pass the same --github-id GitHub knows you by; otherwise link an
 * existing installation explicitly with `npm run link-installation`.
 *
 * Usage:
 *   npm run create-api-key -- --username kshitij --github-id 123456 --name "local dev"
 */
import { pgPool } from "../src/db/postgres.js";
import { upsertUser } from "../src/repositories/users.js";
import { createApiKey } from "../src/repositories/apiKeys.js";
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

  if (!args.username) {
    console.error(
      "Usage: npm run create-api-key -- --username <name> [--github-id <id>] [--email <email>] [--name <key label>]"
    );
    process.exitCode = 1;
    return;
  }

  const githubId = args["github-id"] ? Number(args["github-id"]) : syntheticGithubId(args.username);
  if (!args["github-id"]) {
    console.warn(
      `[create-api-key] no --github-id given, using a synthetic id (${githubId}).\n` +
        `                 This user won't automatically own a real GitHub App installation —\n` +
        `                 run \`npm run link-installation\` to attach one.`
    );
  }

  const user = await upsertUser({
    githubId,
    username: args.username,
    email: args.email ?? null,
  });
  console.log(`[create-api-key] user: ${user.username} (${user.id})`);

  const { row, plaintext } = await createApiKey(user.id, args.name ?? "default");
  console.log(`[create-api-key] key created: ${row.name} (prefix ${row.key_prefix})`);
  console.log(`\n${plaintext}\n`);
  console.log("Save this now — it will not be shown again. Use it as: Authorization: Bearer <key>");
}

main()
  .catch((err) => {
    console.error("[create-api-key] FAILED:", err);
    process.exitCode = 1;
  })
  // See the note in scripts/link-installation.ts: closing the pool only
  // on success means a failure hangs the process instead of exiting.
  .finally(() => pgPool.end());
