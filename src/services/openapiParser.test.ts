import { describe, expect, it } from "vitest";
import { parseOpenApiSpec } from "./openapiParser.js";

const SAMPLE_SPEC = `
openapi: 3.0.0
info:
  title: Example API
  version: "1.0"
paths:
  /v1/users:
    get:
      summary: List users
      responses:
        "200":
          description: OK
    post:
      summary: Create a user
      requestBody:
        required: true
      responses:
        "201":
          description: Created
  /v1/users/{id}:
    get:
      summary: Get a user
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: OK
`;

describe("parseOpenApiSpec", () => {
  it("flattens paths x methods into one endpoint per operation", () => {
    const endpoints = parseOpenApiSpec(SAMPLE_SPEC);

    expect(endpoints).toHaveLength(3);
    expect(endpoints.map((e) => `${e.method} ${e.path}`).sort()).toEqual([
      "get /v1/users",
      "get /v1/users/{id}",
      "post /v1/users",
    ]);
  });

  it("produces a stable hash for identical fragments and a different hash when the operation changes", () => {
    const [before] = parseOpenApiSpec(SAMPLE_SPEC);

    const changedSpec = SAMPLE_SPEC.replace("List users", "List all users");
    const [after] = parseOpenApiSpec(changedSpec);

    expect(before.specHash).not.toEqual(after.specHash);

    // Re-parsing the exact same spec must produce the exact same hash —
    // this is what lets the scan pipeline cheaply skip unchanged endpoints.
    const [reparsed] = parseOpenApiSpec(SAMPLE_SPEC);
    expect(reparsed.specHash).toEqual(before.specHash);
  });

  it("is insensitive to key order (hash is stable regardless of YAML key ordering)", () => {
    const reordered = `
openapi: 3.0.0
info:
  version: "1.0"
  title: Example API
paths:
  /v1/users:
    get:
      responses:
        "200":
          description: OK
      summary: List users
`;
    const [a] = parseOpenApiSpec(SAMPLE_SPEC);
    const [b] = parseOpenApiSpec(reordered);
    expect(a.specHash).toEqual(b.specHash);
  });

  it("throws a clear error on a document with no paths object", () => {
    expect(() => parseOpenApiSpec("openapi: 3.0.0\ninfo:\n  title: x\n  version: '1'\n")).toThrow(
      /missing top-level 'paths'/
    );
  });
});
