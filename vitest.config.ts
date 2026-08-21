import { defineConfig } from "vitest/config";

/**
 * Vitest defaults to globbing `**` for test files, which is fine until
 * something puts a copy of the source tree inside the project — a
 * vendored checkout, an unpacked release, a local backup folder. Then
 * the suite silently starts running several stale copies of itself:
 * the reported test count balloons, and a failure in a months-old copy
 * looks exactly like a failure in the code you just wrote.
 *
 * `.gitignore` does not help here. Vitest does not consult it, so a
 * directory can be correctly excluded from version control and still be
 * collected as tests.
 *
 * Pinning `include` to `src/` fixes it at the root: tests live beside
 * the code they cover, and nothing outside `src/` is a test.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["node_modules", "dist", "_backup_before_sync"],
  },
});
