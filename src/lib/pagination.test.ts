import { describe, expect, it } from "vitest";
import {
  encodeCursor,
  decodeCursor,
  clampPageSize,
  toPage,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from "./pagination.js";

const ID = "33333333-3333-4333-a333-333333333333";
const AT = "2026-08-21T00:00:00.000Z";

describe("cursor encoding", () => {
  it("round-trips a cursor", () => {
    expect(decodeCursor(encodeCursor({ createdAt: AT, id: ID }))).toEqual({ createdAt: AT, id: ID });
  });

  it("survives a timestamp containing the separator character", () => {
    // Timestamps carry colons and, with an offset, can be split on the
    // wrong character — decoding splits on the LAST separator for this
    // reason, since a uuid never contains one.
    const offset = "2026-08-21T00:00:00.000+05:30";
    expect(decodeCursor(encodeCursor({ createdAt: offset, id: ID }))).toEqual({
      createdAt: offset,
      id: ID,
    });
  });

  it("returns null for junk instead of throwing", () => {
    // A bad cursor is a client mistake. Answering with the first page is
    // friendlier, and no less correct, than a 500 from the route.
    for (const junk of ["", "!!!not-base64!!!", "Zm9v", undefined, null]) {
      expect(decodeCursor(junk), String(junk)).toBeNull();
    }
  });

  it("rejects a cursor whose timestamp isn't a date", () => {
    const forged = Buffer.from(`not-a-date|${ID}`, "utf8").toString("base64url");
    expect(decodeCursor(forged)).toBeNull();
  });

  it("rejects a cursor missing either half", () => {
    for (const bad of [`|${ID}`, `${AT}|`]) {
      expect(decodeCursor(Buffer.from(bad, "utf8").toString("base64url")), bad).toBeNull();
    }
  });
});

describe("clampPageSize", () => {
  it("defaults when nothing is asked for", () => {
    expect(clampPageSize(undefined)).toBe(DEFAULT_PAGE_SIZE);
    expect(clampPageSize(Number.NaN)).toBe(DEFAULT_PAGE_SIZE);
  });

  it("honours a reasonable request", () => {
    expect(clampPageSize(25)).toBe(25);
  });

  it("caps an oversized one rather than obeying it", () => {
    // The whole point of paginating is that the caller does not get to
    // choose an unbounded result set.
    expect(clampPageSize(100_000)).toBe(MAX_PAGE_SIZE);
  });

  it("floors a request below one", () => {
    expect(clampPageSize(0)).toBe(DEFAULT_PAGE_SIZE);
    expect(clampPageSize(-5)).toBe(1);
  });
});

describe("toPage", () => {
  const row = (n: number) => ({ id: `id-${n}`, created_at: `2026-08-2${n}T00:00:00.000Z` });

  it("reports no next page when the extra row didn't come back", () => {
    const page = toPage([row(1), row(2)], 5);
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBeNull();
  });

  it("drops the over-fetched row and points the cursor at the last kept one", () => {
    // The caller asks for limit + 1 so "is there more?" is answered
    // without a COUNT over a table that only grows.
    const page = toPage([row(1), row(2), row(3)], 2);
    expect(page.items.map((r) => r.id)).toEqual(["id-1", "id-2"]);
    expect(decodeCursor(page.nextCursor)).toEqual({ createdAt: row(2).created_at, id: "id-2" });
  });

  it("handles an empty result", () => {
    expect(toPage([], 10)).toEqual({ items: [], nextCursor: null });
  });

  it("reports no next page when the result exactly fills it", () => {
    const page = toPage([row(1), row(2)], 2);
    expect(page.nextCursor).toBeNull();
  });
});
