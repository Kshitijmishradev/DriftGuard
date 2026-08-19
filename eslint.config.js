// Minimal flat ESLint config (ESLint 9+). Kept intentionally light —
// this is a portfolio project, not a project that needs a 40-rule
// lint suite to look serious. TS's own strict compiler flags do most
// of the real work already (see tsconfig.json).
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default [
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
    },
  },
  {
    ignores: ["dist/**", "node_modules/**"],
  },
];
