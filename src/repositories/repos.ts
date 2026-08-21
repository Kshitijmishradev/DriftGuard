import { pgPool } from "../db/postgres.js";

export interface RepoRow {
  id: string;
  installation_id: string;
  github_repo_id: string;
  owner: string;
  name: string;
  default_branch: string;
  openapi_spec_path: string | null;
  docs_glob: string;
  is_active: boolean;
  last_scanned_sha: string | null;
}

/**
 * Find-or-create a repo row, reconciling BOTH unique constraints the
 * table declares — `github_repo_id UNIQUE` and `UNIQUE (owner, name)`.
 *
 * A single `ON CONFLICT (github_repo_id)` can only ever arbitrate one of
 * them, so the old version raised
 * `duplicate key value violates unique constraint "repos_owner_name_key"`
 * the moment an owner/name pair was reused by a different repo id —
 * which happens whenever someone deletes and recreates a repo, or frees
 * a name and gives it to another one. Because `deactivateRepo` only
 * flips `is_active` and never deletes, the stale row sits there forever
 * waiting to collide.
 *
 * Three cases, in order, inside one transaction:
 *
 *  1. **Known by GitHub id.** The ordinary path, and the one that
 *     handles renames — GitHub keeps the id and changes the name.
 *  2. **Name taken by a different id.** GitHub cannot have two repos
 *     sharing a full name, so the resident row describes a repo that no
 *     longer exists under it. Adopt the row rather than colliding with
 *     it: keeping its primary key preserves the endpoints, doc pages and
 *     drift events that cascade from it.
 *  3. **Genuinely new.** Insert.
 */
export async function upsertRepo(params: {
  installationId: string;
  githubRepoId: number;
  owner: string;
  name: string;
  defaultBranch: string;
}): Promise<RepoRow> {
  const args = [
    params.installationId,
    params.githubRepoId,
    params.owner,
    params.name,
    params.defaultBranch,
  ];

  const client = await pgPool.connect();
  try {
    await client.query("BEGIN");

    const byId = await client.query<RepoRow>(
      `UPDATE repos SET
         installation_id = $1, owner = $3, name = $4, default_branch = $5,
         is_active = true, updated_at = now()
       WHERE github_repo_id = $2
       RETURNING *`,
      args
    );
    if (byId.rows[0]) {
      await client.query("COMMIT");
      return byId.rows[0];
    }

    const byName = await client.query<RepoRow>(
      `UPDATE repos SET
         installation_id = $1, github_repo_id = $2, default_branch = $5,
         is_active = true, updated_at = now()
       WHERE owner = $3 AND name = $4
       RETURNING *`,
      args
    );
    if (byName.rows[0]) {
      await client.query("COMMIT");
      return byName.rows[0];
    }

    const inserted = await client.query<RepoRow>(
      `INSERT INTO repos (installation_id, github_repo_id, owner, name, default_branch)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      args
    );
    await client.query("COMMIT");
    return inserted.rows[0];
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function deactivateRepo(githubRepoId: number): Promise<void> {
  await pgPool.query(`UPDATE repos SET is_active = false, updated_at = now() WHERE github_repo_id = $1`, [
    githubRepoId,
  ]);
}

export async function findRepoByGithubId(githubRepoId: number): Promise<RepoRow | null> {
  const { rows } = await pgPool.query<RepoRow>(`SELECT * FROM repos WHERE github_repo_id = $1`, [
    githubRepoId,
  ]);
  return rows[0] ?? null;
}

/**
 * Every read below is scoped to the calling user by joining through
 * `installations.installed_by_user_id` — the ownership link recorded
 * from the webhook's `sender` (see services/ingestion.ts). There is
 * deliberately no unscoped "list all repos" function: an unscoped query
 * that merely *happens* not to be called from a route today is one
 * careless import away from becoming a data leak, so the safe version
 * is the only version available.
 *
 * Scope of "owner": the GitHub user who installed the app. Team members
 * of an org installation are NOT covered — that needs an explicit
 * memberships/teams model, which is a product decision rather than a
 * missing line of SQL. Called out in the README as a known boundary.
 */
const SCOPED_REPO_SELECT = `
  SELECT r.* FROM repos r
  JOIN installations i ON i.id = r.installation_id
  WHERE i.installed_by_user_id = $1
`;

export async function listReposForUser(userId: string): Promise<RepoRow[]> {
  const { rows } = await pgPool.query<RepoRow>(
    `${SCOPED_REPO_SELECT} AND r.is_active = true ORDER BY r.owner, r.name`,
    [userId]
  );
  return rows;
}

export async function findRepoByIdForUser(userId: string, id: string): Promise<RepoRow | null> {
  const { rows } = await pgPool.query<RepoRow>(`${SCOPED_REPO_SELECT} AND r.id = $2`, [userId, id]);
  return rows[0] ?? null;
}

/**
 * Looked up by owner/name rather than by our internal id or GitHub's
 * numeric id because that's the only identifying info an MCP client
 * (an AI agent, a human's editor) actually has — it knows "which repo
 * am I in", not our database's primary key. Still user-scoped: owner
 * and name are public strings, so without the scope this would be an
 * open read of any tracked repo by anyone who can guess a repo name.
 */
export async function findRepoByOwnerAndNameForUser(
  userId: string,
  owner: string,
  name: string
): Promise<RepoRow | null> {
  const { rows } = await pgPool.query<RepoRow>(
    `${SCOPED_REPO_SELECT} AND r.owner = $2 AND r.name = $3 AND r.is_active = true`,
    [userId, owner, name]
  );
  return rows[0] ?? null;
}

/**
 * Unscoped by necessity — the ingestion pipeline and drift worker run
 * as the system, reacting to GitHub webhooks and queue jobs rather than
 * to an authenticated user. Kept deliberately separate from the scoped
 * reads above so "which of these is safe to call from a route handler"
 * is answerable by name alone.
 */
export async function findRepoByIdInternal(id: string): Promise<RepoRow | null> {
  const { rows } = await pgPool.query<RepoRow>(`SELECT * FROM repos WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

/** Persist an auto-detected OpenAPI spec path so future scans don't re-probe for it. */
export async function setOpenApiSpecPath(repoId: string, specPath: string): Promise<void> {
  await pgPool.query(`UPDATE repos SET openapi_spec_path = $1, updated_at = now() WHERE id = $2`, [
    specPath,
    repoId,
  ]);
}

export async function markScanned(repoId: string, commitSha: string): Promise<void> {
  await pgPool.query(`UPDATE repos SET last_scanned_sha = $1, updated_at = now() WHERE id = $2`, [
    commitSha,
    repoId,
  ]);
}
