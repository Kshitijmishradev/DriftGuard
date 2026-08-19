import { Pool } from "pg";
import { env } from "../config/env.js";

/**
 * Shared connection pool for all relational reads/writes (users, repos,
 * endpoints, drift events, api keys). Keep it boring: one pool, reused
 * everywhere, closed once on graceful shutdown.
 */
export const pgPool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
});

pgPool.on("error", (err) => {
  // A dropped idle client shouldn't crash the process; log and move on.
  console.error("[postgres] unexpected error on idle client", err);
});

export async function withTransaction<T>(
  fn: (client: import("pg").PoolClient) => Promise<T>
): Promise<T> {
  const client = await pgPool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function pgHealthCheck(): Promise<boolean> {
  try {
    await pgPool.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}
