import { pgPool } from "../db/postgres.js";

export interface InstallationRow {
  id: string;
  github_installation_id: string;
  account_login: string;
  account_type: string;
  installed_by_user_id: string | null;
}

export async function upsertInstallation(params: {
  githubInstallationId: number;
  accountLogin: string;
  accountType: "User" | "Organization";
  /**
   * The DriftGuard user who installed the app — this is the link that
   * makes per-user data scoping possible (repos join through here; see
   * repositories/repos.ts). Populated from the webhook's `sender` on
   * installation.created. COALESCE'd on conflict so a later webhook
   * that doesn't carry a sender never *erases* known ownership.
   */
  installedByUserId?: string | null;
}): Promise<InstallationRow> {
  const { rows } = await pgPool.query<InstallationRow>(
    `INSERT INTO installations (github_installation_id, account_login, account_type, installed_by_user_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (github_installation_id)
     DO UPDATE SET
       account_login = EXCLUDED.account_login,
       account_type = EXCLUDED.account_type,
       installed_by_user_id = COALESCE(EXCLUDED.installed_by_user_id, installations.installed_by_user_id)
     RETURNING *`,
    [params.githubInstallationId, params.accountLogin, params.accountType, params.installedByUserId ?? null]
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

/**
 * Ops escape hatch used by scripts/link-installation.ts: attach an
 * existing installation to a user after the fact. Needed because
 * installations created before ownership tracking existed (or by a
 * webhook whose sender didn't resolve to a user) would otherwise be
 * invisible to every scoped query, with no way to claim them.
 */
export async function setInstallationOwner(
  githubInstallationId: number,
  userId: string
): Promise<InstallationRow | null> {
  const { rows } = await pgPool.query<InstallationRow>(
    `UPDATE installations SET installed_by_user_id = $2 WHERE github_installation_id = $1 RETURNING *`,
    [githubInstallationId, userId]
  );
  return rows[0] ?? null;
}

export async function listUnownedInstallations(): Promise<InstallationRow[]> {
  const { rows } = await pgPool.query<InstallationRow>(
    `SELECT * FROM installations WHERE installed_by_user_id IS NULL ORDER BY account_login`
  );
  return rows;
}
