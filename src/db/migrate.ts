import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pgPool } from "./postgres.js";

/**
 * Minimal, dependency-free migration runner: applies every .sql file in
 * db/migrations in filename order, tracked in a schema_migrations table.
 * Good enough for a portfolio project; swap for node-pg-migrate or
 * Prisma migrate if this ever needs to be a real product.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, "migrations");

async function run() {
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  const applied = new Set(
    (await pgPool.query("SELECT filename FROM schema_migrations")).rows.map((r) => r.filename)
  );

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`[migrate] skipping already-applied ${file}`);
      continue;
    }
    console.log(`[migrate] applying ${file}`);
    const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    await pgPool.query("BEGIN");
    try {
      await pgPool.query(sql);
      await pgPool.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await pgPool.query("COMMIT");
    } catch (err) {
      await pgPool.query("ROLLBACK");
      throw err;
    }
  }

  console.log("[migrate] done");
  await pgPool.end();
}

run().catch((err) => {
  console.error("[migrate] failed:", err);
  process.exit(1);
});
