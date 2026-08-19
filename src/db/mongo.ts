import { MongoClient, type Db } from "mongodb";
import { env } from "../config/env.js";

/**
 * Mongo holds the large, schema-flexible, versioned blobs: raw doc
 * content and raw OpenAPI spec snapshots per commit. Postgres holds the
 * relational pointers (doc_pages.mongo_snapshot_id, etc). Deliberately
 * split this way rather than jamming everything into one database.
 */
let client: MongoClient | null = null;
let db: Db | null = null;

export async function connectMongo(): Promise<Db> {
  if (db) return db;
  client = new MongoClient(env.MONGODB_URI);
  await client.connect();
  db = client.db(env.MONGODB_DB);

  // Indexes for the two core collections.
  await db.collection("doc_snapshots").createIndex({ repoId: 1, filePath: 1, commitSha: 1 });
  await db.collection("openapi_snapshots").createIndex({ repoId: 1, commitSha: 1 });

  return db;
}

export function getMongo(): Db {
  if (!db) {
    throw new Error("Mongo not connected yet — call connectMongo() during boot first.");
  }
  return db;
}

export async function mongoHealthCheck(): Promise<boolean> {
  try {
    if (!client) return false;
    await client.db().command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

export async function closeMongo(): Promise<void> {
  await client?.close();
  client = null;
  db = null;
}

/** Shape of a document-content snapshot, stored per commit. */
export interface DocSnapshot {
  repoId: string;
  filePath: string;
  commitSha: string;
  content: string;
  contentHash: string;
  createdAt: Date;
}

/** Shape of a raw OpenAPI spec snapshot, stored per commit. */
export interface OpenApiSnapshot {
  repoId: string;
  commitSha: string;
  spec: unknown;
  createdAt: Date;
}
