import type { EmitterWebhookEvent } from "@octokit/webhooks";
import { getGithubApp } from "../config/github.js";
import {
  upsertInstallation,
  deleteInstallation,
  findInstallationByGithubId,
} from "../repositories/installations.js";
import { upsertRepo, deactivateRepo, findRepoByGithubId, type RepoRow } from "../repositories/repos.js";
import { upsertUser } from "../repositories/users.js";
import { scanRepoAtCommit } from "./scan.js";

/**
 * Webhook event handlers. Each one is deliberately small: figure out
 * what changed at the GitHub-object level, translate it into our own
 * `installations` / `repos` rows, and — for push/PR events — kick off
 * `scanRepoAtCommit`, which does the actual content diffing.
 */

export async function handleInstallationCreated(
  payload: EmitterWebhookEvent<"installation.created">["payload"]
): Promise<void> {
  // GitHub tells us exactly who clicked "Install" via `sender` — that's
  // the ownership link every scoped API query depends on (see
  // repositories/repos.ts). Without it, an installation belongs to
  // nobody and its repos are invisible to the REST API and MCP server.
  const ownerUserId = await resolveSenderUserId(payload.sender);

  const installation = await upsertInstallation({
    githubInstallationId: payload.installation.id,
    accountLogin: accountLogin(payload.installation.account),
    accountType: (payload.installation.account && "type" in payload.installation.account
      ? payload.installation.account.type
      : "User") as "User" | "Organization",
    installedByUserId: ownerUserId,
  });

  for (const repo of payload.repositories ?? []) {
    const [owner, name] = repo.full_name.split("/");
    await upsertRepo({
      installationId: installation.id,
      githubRepoId: repo.id,
      owner,
      name,
      defaultBranch: "main", // corrected on first push event; the installation payload doesn't include it
    });
  }

  console.log(
    `[ingestion] installation created for ${installation.account_login} (${payload.repositories?.length ?? 0} repos)`
  );
}

export async function handleInstallationDeleted(
  payload: EmitterWebhookEvent<"installation.deleted">["payload"]
): Promise<void> {
  await deleteInstallation(payload.installation.id);
  console.log(`[ingestion] installation deleted: ${payload.installation.id}`);
}

export async function handleInstallationRepositoriesChanged(
  payload: EmitterWebhookEvent<"installation_repositories">["payload"]
): Promise<void> {
  // Also claims ownership here, not just on installation.created: this
  // event can legitimately arrive first (webhook delivery order isn't
  // guaranteed), and upsertInstallation COALESCEs so a null sender never
  // clears an owner we already recorded.
  const ownerUserId = await resolveSenderUserId(payload.sender);

  const installation = await upsertInstallation({
    githubInstallationId: payload.installation.id,
    accountLogin: accountLogin(payload.installation.account),
    accountType: (payload.installation.account && "type" in payload.installation.account
      ? payload.installation.account.type
      : "User") as "User" | "Organization",
    installedByUserId: ownerUserId,
  });

  for (const repo of payload.repositories_added ?? []) {
    const [owner, name] = repo.full_name.split("/");
    await upsertRepo({
      installationId: installation.id,
      githubRepoId: repo.id,
      owner,
      name,
      defaultBranch: "main",
    });
  }

  for (const repo of payload.repositories_removed ?? []) {
    if (repo.id === undefined) continue;
    await deactivateRepo(repo.id);
  }
}

export async function handlePush(payload: EmitterWebhookEvent<"push">["payload"]): Promise<void> {
  if (payload.deleted) return; // branch deletion, nothing to scan
  if (!payload.installation) return; // shouldn't happen for a GitHub App-sourced event, but be defensive

  const repo = await ensureRepoRegistered(payload.installation.id, {
    id: payload.repository.id,
    fullName: payload.repository.full_name,
    defaultBranch: payload.repository.default_branch,
  });

  const branch = payload.ref.replace("refs/heads/", "");
  if (branch !== repo.default_branch) {
    return; // only scan the default branch on push; PRs are handled separately
  }

  const octokit = await getGithubApp().getInstallationOctokit(payload.installation.id);
  await scanRepoAtCommit(octokit, repo, payload.after);
}

export async function handlePullRequest(
  payload: EmitterWebhookEvent<"pull_request.opened" | "pull_request.synchronize">["payload"]
): Promise<void> {
  if (!payload.installation) return;

  const repo = await ensureRepoRegistered(payload.installation.id, {
    id: payload.repository.id,
    fullName: payload.repository.full_name,
    defaultBranch: payload.repository.default_branch,
  });

  const octokit = await getGithubApp().getInstallationOctokit(payload.installation.id);

  // Scans the PR's head commit so drift is caught *before* merge. Phase 5
  // (GitHub PR bot) will use this same scan's results to post a comment;
  // for now it just gets the data into Postgres/Mongo like any other scan.
  await scanRepoAtCommit(octokit, repo, payload.pull_request.head.sha, {
    pullRequestNumber: payload.number,
  });
}

/**
 * Push/PR events should always follow an `installation` event in
 * practice, but webhook delivery order isn't guaranteed and redeliveries
 * happen — so every entry point that needs a repo row finds-or-creates
 * one instead of assuming it already exists.
 */
async function ensureRepoRegistered(
  githubInstallationId: number,
  repo: { id: number; fullName: string; defaultBranch: string }
): Promise<RepoRow> {
  const existing = await findRepoByGithubId(repo.id);
  if (existing) return existing;

  let installation = await findInstallationByGithubId(githubInstallationId);
  if (!installation) {
    // We don't have account login/type without re-fetching the
    // installation from GitHub; store a placeholder and let a future
    // `installation` event (or a manual backfill) fill in the real value.
    installation = await upsertInstallation({
      githubInstallationId,
      accountLogin: "unknown",
      accountType: "Organization",
    });
  }

  const [owner, name] = repo.fullName.split("/");
  return upsertRepo({
    installationId: installation.id,
    githubRepoId: repo.id,
    owner,
    name,
    defaultBranch: repo.defaultBranch,
  });
}

function accountLogin(account: { login?: string; slug?: string; name?: string | null } | null | undefined): string {
  if (!account) return "unknown";
  return account.login ?? account.slug ?? account.name ?? "unknown";
}

/**
 * Turns the webhook's `sender` (the GitHub user who performed the
 * action) into a DriftGuard user id, creating the user row on first
 * sight. Returns null rather than throwing if the payload has no usable
 * sender — an installation with no known owner is recoverable via
 * `npm run link-installation`, but a webhook handler that threw here
 * would drop the whole installation instead.
 */
async function resolveSenderUserId(
  sender: { id?: number; login?: string; avatar_url?: string } | null | undefined
): Promise<string | null> {
  if (!sender?.id || !sender.login) return null;
  const user = await upsertUser({
    githubId: sender.id,
    username: sender.login,
    avatarUrl: sender.avatar_url ?? null,
  });
  return user.id;
}
