import { pgPool } from "../db/postgres.js";
import { generateApiKey, type GeneratedApiKey } from "../lib/apiKey.js";

export interface ApiKeyRow {
  id: string;
  user_id: string;
  name: string;
  key_hash: string;
  key_prefix: string;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

/** Creates a new key and returns both the stored row and the one-time plaintext secret. */
export async function createApiKey(
  userId: string,
  name: string
): Promise<{ row: ApiKeyRow; plaintext: string }> {
  const generated: GeneratedApiKey = generateApiKey();
  const { rows } = await pgPool.query<ApiKeyRow>(
    `INSERT INTO api_keys (user_id, name, key_hash, key_prefix)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [userId, name, generated.hash, generated.prefix]
  );
  return { row: rows[0], plaintext: generated.plaintext };
}

/** Looks up a live (non-revoked) key by its hash — the hot path every authenticated request takes. */
export async function findActiveApiKeyByHash(hash: string): Promise<ApiKeyRow | null> {
  const { rows } = await pgPool.query<ApiKeyRow>(
    `SELECT * FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL`,
    [hash]
  );
  return rows[0] ?? null;
}

/** Best-effort last-used stamp — never awaited on the critical request path (see middleware/auth.ts). */
export async function touchApiKeyLastUsed(id: string): Promise<void> {
  await pgPool.query(`UPDATE api_keys SET last_used_at = now() WHERE id = $1`, [id]);
}

export async function listApiKeysForUser(userId: string): Promise<ApiKeyRow[]> {
  const { rows } = await pgPool.query<ApiKeyRow>(
    `SELECT * FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC`,
    [userId]
  );
  return rows;
}

/** Scoped to userId so one user can't revoke another user's key by guessing an id. */
export async function revokeApiKey(id: string, userId: string): Promise<boolean> {
  const { rowCount } = await pgPool.query(
    `UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [id, userId]
  );
  return (rowCount ?? 0) > 0;
}
