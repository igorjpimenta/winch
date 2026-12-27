// eslint.config.mjs — core-rules gate for changed files; no plugins, no
// type-aware rules (the repo has no type checker). Invoked by
// scripts/check-lint.mjs locally and in CI's style job. The rule-to-doc
// mapping lives in .agents/rules/code-standards.md's Verification table.
export default [
  {
    rules: {
      eqeqeq: "error",
      "no-var": "error",
      "max-lines-per-function": ["error", 30],
      "max-params": ["error", 5],
      "max-depth": ["error", 3],
    },
  },
];
