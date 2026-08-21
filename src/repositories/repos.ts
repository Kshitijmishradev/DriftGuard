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

export async function upsertRepo(params: {
  installationId: string;
  githubRepoId: number;
  owner: string;
  name: string;
  defaultBranch: string;
}): Promise<RepoRow> {
  const { rows } = await pgPool.query<RepoRow>(
    `INSERT INTO repos (installation_id, github_repo_id, owner, name, default_branch)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (github_repo_id)
     DO UPDATE SET
       owner = EXCLUDED.owner,
       name = EXCLUDED.name,
       default_branch = EXCLUDED.default_branch,
       is_active = true,
       updated_at = now()
     RETURNING *`,
    [params.installationId, params.githubRepoId, params.owner, params.name, params.defaultBranch]
  );
  return rows[0];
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
