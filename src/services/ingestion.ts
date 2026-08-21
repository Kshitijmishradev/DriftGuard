import type { EmitterWebhookEvent } from "@octokit/webhooks";
import {
  upsertInstallation,
  deleteInstallation,
  findInstallationByGithubId,
  type InstallationRow,
} from "../repositories/installations.js";
import { upsertRepo, deactivateRepo, type RepoRow } from "../repositories/repos.js";
import { upsertUser } from "../repositories/users.js";
import { enqueueRepoScan } from "../jobs/queue.js";

/**
 * Webhook event handlers. Each one is deliberately small: figure out
 * what changed at the GitHub-object level, translate it into our own
 * `installations` / `repos` rows, and — for push/PR events — enqueue a
 * scan.
 *
 * Note what these handlers do NOT do: any GitHub content fetching. That
 * work belongs to the repo-scan worker, because everything here runs
 * inside GitHub's ten-second webhook delivery window.
 */

/** Who GitHub says did this, and where it happened. */
interface RepoDescriptor {
  id: number;
  fullName: string;
  defaultBranch: string;
  ownerType?: string;
}

type Sender = { id?: number; login?: string; avatar_url?: string } | null | undefined;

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
      // The installation payload genuinely doesn't carry default_branch.
      // This is a placeholder, and unlike the previous version it really
      // is corrected on the first push — ensureRepoRegistered() below no
      // longer short-circuits when the repo row already exists.
      defaultBranch: "main",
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

export async function handlePush(
  payload: EmitterWebhookEvent<"push">["payload"],
  deliveryId?: string
): Promise<void> {
  if (payload.deleted) return; // branch deletion, nothing to scan
  if (!payload.installation) return; // shouldn't happen for a GitHub App-sourced event, but be defensive

  const repo = await ensureRepoRegistered(
    payload.installation.id,
    {
      id: payload.repository.id,
      fullName: payload.repository.full_name,
      defaultBranch: payload.repository.default_branch,
      ownerType: payload.repository.owner?.type,
    },
    payload.sender
  );

  const branch = payload.ref.replace("refs/heads/", "");
  if (branch !== repo.default_branch) {
    return; // only scan the default branch on push; PRs are handled separately
  }

  await enqueueRepoScan({
    repoId: repo.id,
    githubInstallationId: payload.installation.id,
    commitSha: payload.after,
    deliveryId,
  });
}

export async function handlePullRequest(
  payload: EmitterWebhookEvent<"pull_request.opened" | "pull_request.synchronize">["payload"],
  deliveryId?: string
): Promise<void> {
  if (!payload.installation) return;

  const repo = await ensureRepoRegistered(
    payload.installation.id,
    {
      id: payload.repository.id,
      fullName: payload.repository.full_name,
      defaultBranch: payload.repository.default_branch,
      ownerType: payload.repository.owner?.type,
    },
    payload.sender
  );

  // Scans the PR's head commit so drift is caught *before* merge. The
  // scan runs in preview mode (see services/scan.ts) so nothing it finds
  // overwrites what the default branch says.
  await enqueueRepoScan({
    repoId: repo.id,
    githubInstallationId: payload.installation.id,
    commitSha: payload.pull_request.head.sha,
    pullRequestNumber: payload.number,
    deliveryId,
  });
}

/**
 * Find-or-reconcile the repo row behind a push/PR event.
 *
 * Push and PR events should always follow an `installation` event, but
 * delivery order isn't guaranteed and redeliveries happen — so this
 * finds-or-creates rather than assuming the row exists.
 *
 * It deliberately does NOT return early when the repo is already known.
 * The previous version did, which quietly broke two things: the
 * placeholder `default_branch: "main"` written by
 * handleInstallationCreated was never replaced with the repo's real
 * branch (so a `master`-default repo compared 'master' against 'main' on
 * every push and silently never scanned), and an installation that had
 * been created without a sender never got a chance to acquire one.
 * Reconciling on every event costs two upserts and makes both
 * self-healing.
 */
async function ensureRepoRegistered(
  githubInstallationId: number,
  repo: RepoDescriptor,
  sender: Sender
): Promise<RepoRow> {
  const [owner, name] = repo.fullName.split("/");
  const installation = await ensureInstallation(githubInstallationId, owner, repo.ownerType, sender);

  return upsertRepo({
    installationId: installation.id,
    githubRepoId: repo.id,
    owner,
    name,
    defaultBranch: repo.defaultBranch,
  });
}

/**
 * Find-or-create the installation row, claiming ownership from the
 * event's sender whenever we don't already have it.
 *
 * The ownership claim is the important part. This used to write
 * `accountLogin: "unknown"` with no `installedByUserId` at all, on the
 * theory that "a future installation event will fill in the real value".
 * It won't: GitHub sends `installation.created` exactly once, so if it
 * arrives after a push — or fails to arrive — nothing ever supplies the
 * owner. Since every user-facing query joins through
 * `installations.installed_by_user_id`, that repo then scans happily,
 * accumulates endpoints and drift events, and shows up in nobody's
 * `GET /api/repos`, recoverable only via `npm run link-installation`.
 *
 * The account login is recoverable here too: `owner/name` is right there
 * in the push payload's `full_name`, so there is no reason to store
 * "unknown".
 */
async function ensureInstallation(
  githubInstallationId: number,
  ownerLogin: string,
  ownerType: string | undefined,
  sender: Sender
): Promise<InstallationRow> {
  const existing = await findInstallationByGithubId(githubInstallationId);

  // Already owned and named — nothing to reconcile, skip the write.
  if (existing?.installed_by_user_id && existing.account_login !== "unknown") {
    return existing;
  }

  const ownerUserId = await resolveSenderUserId(sender);

  return upsertInstallation({
    githubInstallationId,
    accountLogin: existing?.account_login && existing.account_login !== "unknown"
      ? existing.account_login
      : ownerLogin,
    accountType: normalizeAccountType(ownerType ?? existing?.account_type),
    // COALESCE'd in the SQL, so a sender-less event can never erase an
    // owner we already know.
    installedByUserId: ownerUserId,
  });
}

function normalizeAccountType(value: string | undefined): "User" | "Organization" {
  return value === "User" ? "User" : "Organization";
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
async function resolveSenderUserId(sender: Sender): Promise<string | null> {
  if (!sender?.id || !sender.login) return null;
  const user = await upsertUser({
    githubId: sender.id,
    username: sender.login,
    avatarUrl: sender.avatar_url ?? null,
  });
  return user.id;
}
