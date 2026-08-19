import { createHash } from "node:crypto";

/** Deterministic content hash used to cheaply detect "did this change at all". */
export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Stable hash of a JSON-serializable value (key order doesn't matter). */
export function hashJson(value: unknown): string {
  return sha256(stableStringify(value));
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}
