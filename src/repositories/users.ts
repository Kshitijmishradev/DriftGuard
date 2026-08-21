import { pgPool } from "../db/postgres.js";

export interface UserRow {
  id: string;
  github_id: string;
  username: string;
  email: string | null;
  avatar_url: string | null;
}

export async function upsertUser(params: {
  githubId: number;
  username: string;
  email?: string | null;
  avatarUrl?: string | null;
}): Promise<UserRow> {
  const { rows } = await pgPool.query<UserRow>(
    `INSERT INTO users (github_id, username, email, avatar_url)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (github_id)
     DO UPDATE SET
       username = EXCLUDED.username,
       -- COALESCE so a webhook-sourced upsert (which carries no email)
       -- doesn't wipe an email we already knew about.
       email = COALESCE(EXCLUDED.email, users.email),
       avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
       updated_at = now()
     RETURNING *`,
    [params.githubId, params.username, params.email ?? null, params.avatarUrl ?? null]
  );
  return rows[0];
}

export async function findUserByGithubId(githubId: number): Promise<UserRow | null> {
  const { rows } = await pgPool.query<UserRow>(`SELECT * FROM users WHERE github_id = $1`, [githubId]);
  return rows[0] ?? null;
}
