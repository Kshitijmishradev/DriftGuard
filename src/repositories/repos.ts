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

export async function findRepoById(id: string): Promise<RepoRow | null> {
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
