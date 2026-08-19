import { pgPool } from "../db/postgres.js";

export interface InstallationRow {
  id: string;
  github_installation_id: string;
  account_login: string;
  account_type: string;
}

export async function upsertInstallation(params: {
  githubInstallationId: number;
  accountLogin: string;
  accountType: "User" | "Organization";
}): Promise<InstallationRow> {
  const { rows } = await pgPool.query<InstallationRow>(
    `INSERT INTO installations (github_installation_id, account_login, account_type)
     VALUES ($1, $2, $3)
     ON CONFLICT (github_installation_id)
     DO UPDATE SET account_login = EXCLUDED.account_login, account_type = EXCLUDED.account_type
     RETURNING *`,
    [params.githubInstallationId, params.accountLogin, params.accountType]
  );
  return rows[0];
}

export async function deleteInstallation(githubInstallationId: number): Promise<void> {
  // ON DELETE CASCADE on repos.installation_id takes care of the rest.
  await pgPool.query(`DELETE FROM installations WHERE github_installation_id = $1`, [
    githubInstallationId,
  ]);
}

export async function findInstallationByGithubId(
  githubInstallationId: number
): Promise<InstallationRow | null> {
  const { rows } = await pgPool.query<InstallationRow>(
    `SELECT * FROM installations WHERE github_installation_id = $1`,
    [githubInstallationId]
  );
  return rows[0] ?? null;
}
