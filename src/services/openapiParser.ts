import yaml from "js-yaml";
import { hashJson } from "../lib/hash.js";

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

export interface ParsedEndpoint {
  method: string;
  path: string;
  /** The raw operation object for this method+path, straight from the spec. */
  fragment: unknown;
  /** Content hash of `fragment` — cheap way to know "did this endpoint change at all". */
  specHash: string;
}

/**
 * Parses a raw OpenAPI 3.x document (YAML or JSON — js-yaml handles both,
 * since JSON is a YAML subset) into a flat list of endpoints. Doesn't
 * attempt full $ref resolution; for a portfolio-scope drift detector,
 * hashing the raw operation fragment is enough to notice "this changed"
 * even without fully dereferencing shared schemas.
 */
/**
 * Pulls one endpoint's spec fragment out of an already-parsed OpenAPI
 * document. Kept here rather than inline so the Mongo-backed reader
 * (services/snapshots.ts) and the in-memory preview path used for PR
 * scans agree on what "this endpoint's spec" means.
 */
export function extractEndpointFragment(
  spec: unknown,
  method: string,
  path: string
): unknown | null {
  const paths = (spec as { paths?: Record<string, Record<string, unknown>> } | null)?.paths;
  return paths?.[path]?.[method.toLowerCase()] ?? null;
}

export function parseOpenApiSpec(raw: string): ParsedEndpoint[] {
  const doc = yaml.load(raw);

  if (!doc || typeof doc !== "object" || !("paths" in doc)) {
    throw new Error("Not a valid OpenAPI document: missing top-level 'paths' object.");
  }

  const paths = (doc as { paths: Record<string, unknown> }).paths;
  const endpoints: ParsedEndpoint[] = [];

  for (const [path, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== "object") continue;

    for (const method of HTTP_METHODS) {
      const operation = (pathItem as Record<string, unknown>)[method];
      if (!operation) continue;

      endpoints.push({
        method,
        path,
        fragment: operation,
        specHash: hashJson(operation),
      });
    }
  }

  return endpoints;
}
