import { ObjectId } from "mongodb";
import { getMongo, type DocSnapshot, type OpenApiSnapshot } from "../db/mongo.js";

/** Stores a raw doc-page content snapshot for this commit; returns its Mongo _id as a string. */
export async function storeDocSnapshot(snapshot: Omit<DocSnapshot, "createdAt">): Promise<string> {
  const { insertedId } = await getMongo()
    .collection<DocSnapshot>("doc_snapshots")
    .insertOne({ ...snapshot, createdAt: new Date() });
  return insertedId.toString();
}

/** Stores the raw OpenAPI spec for this commit (once per commit, shared by all endpoints); returns its Mongo _id. */
export async function storeOpenApiSnapshot(snapshot: Omit<OpenApiSnapshot, "createdAt">): Promise<string> {
  const { insertedId } = await getMongo()
    .collection<OpenApiSnapshot>("openapi_snapshots")
    .insertOne({ ...snapshot, createdAt: new Date() });
  return insertedId.toString();
}

/** Fetches a doc page's raw content back out of Mongo by its snapshot id. */
export async function getDocSnapshotContent(mongoSnapshotId: string): Promise<string | null> {
  if (!ObjectId.isValid(mongoSnapshotId)) return null;
  const doc = await getMongo()
    .collection<DocSnapshot>("doc_snapshots")
    .findOne({ _id: new ObjectId(mongoSnapshotId) } as never);
  return doc?.content ?? null;
}

/** Fetches a specific endpoint's operation fragment back out of a stored OpenAPI snapshot. */
export async function getOpenApiEndpointFragment(
  mongoSnapshotId: string,
  method: string,
  path: string
): Promise<unknown | null> {
  if (!ObjectId.isValid(mongoSnapshotId)) return null;
  const doc = await getMongo()
    .collection<OpenApiSnapshot>("openapi_snapshots")
    .findOne({ _id: new ObjectId(mongoSnapshotId) } as never);
  if (!doc) return null;
  const spec = doc.spec as { paths?: Record<string, Record<string, unknown>> };
  return spec.paths?.[path]?.[method.toLowerCase()] ?? null;
}
