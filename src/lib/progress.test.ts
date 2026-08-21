import { describe, expect, it } from "vitest";
import { counter, elapsed, method, truncate } from "./progress.js";

describe("elapsed", () => {
  it("uses milliseconds below a second", () => {
    expect(elapsed(1000, 1820)).toBe("820ms");
  });

  it("uses seconds with one decimal up to a minute", () => {
    expect(elapsed(0, 4100)).toBe("4.1s");
    expect(elapsed(0, 59_900)).toBe("59.9s");
  });

  it("switches to minutes past a minute", () => {
    expect(elapsed(0, 123_000)).toBe("2m 03s");
  });

  it("never reports a negative duration", () => {
    // A clock that steps backwards mid-scan would otherwise print
    // something like "-4.1s", which reads as a bug in the scan rather
    // than a bug in the clock.
    expect(elapsed(5000, 1000)).toBe("0ms");
  });
});

describe("counter", () => {
  it("right-aligns so the column doesn't shift as the count grows", () => {
    expect(counter(3, 10)).toBe(" 3/10");
    expect(counter(10, 10)).toBe("10/10");
  });

  it("needs no padding when the total is single-digit", () => {
    expect(counter(1, 9)).toBe("1/9");
  });
});

describe("method", () => {
  it("pads to the width of the longest HTTP method", () => {
    expect(method("get")).toBe("GET   ");
    expect(method("delete")).toBe("DELETE");
    expect(method("get").length).toBe(method("delete").length);
  });
});

describe("truncate", () => {
  it("leaves short values alone", () => {
    expect(truncate("/api/repos")).toBe("/api/repos");
  });

  it("keeps the tail, since that is the distinctive part of a path", () => {
    const long = "/api/v1/organizations/{orgId}/projects/{projectId}/settings";
    const result = truncate(long, 20);
    expect(result).toHaveLength(20);
    expect(result.startsWith("…")).toBe(true);
    expect(long.endsWith(result.slice(1))).toBe(true);
  });
});
