// check-lint.test.js — check-lint.mjs: changed-file selection for the ESLint gate.
import test from "node:test";
import assert from "node:assert/strict";
import { changedJsFiles } from "../../../scripts/check-lint.mjs";

test("modified and added JS files are linted; deletions and non-JS are skipped", () => {
  const nameStatus = [
    "M\tsrc/tools/stale.js",
    "A\tsrc/store/stale.js",
    "D\tsrc/old.js",
    "M\tREADME.md",
    "A\teslint.config.mjs",
    "M\tpackage.json",
  ].join("\n");
  assert.deepEqual(changedJsFiles(nameStatus), [
    "src/tools/stale.js",
    "src/store/stale.js",
    "eslint.config.mjs",
  ]);
});

test("renames contribute their new path, once", () => {
  const nameStatus = ["R100\tsrc/a.js\tsrc/b.js", "M\tsrc/b.js"].join("\n");
  assert.deepEqual(changedJsFiles(nameStatus), ["src/b.js"]);
});

test("an empty diff yields no files", () => {
  assert.deepEqual(changedJsFiles(""), []);
});
