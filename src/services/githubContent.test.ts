import { describe, expect, it } from "vitest";
import { parseDocsGlob } from "./githubContent.js";

describe("parseDocsGlob", () => {
  it("derives a path prefix and extension list from the default glob", () => {
    const { prefix, extensions } = parseDocsGlob("docs/**/*.{md,mdx}");
    expect(prefix).toBe("docs/");
    expect(extensions).toEqual([".md", ".mdx"]);
  });

  it("handles a glob with no brace extension list by defaulting to md/mdx", () => {
    const { prefix, extensions } = parseDocsGlob("documentation/**/*.md");
    expect(prefix).toBe("documentation/");
    expect(extensions).toEqual([".md", ".mdx"]);
  });

  it("handles a single extension in braces", () => {
    const { extensions } = parseDocsGlob("docs/**/*.{mdx}");
    expect(extensions).toEqual([".mdx"]);
  });
});
