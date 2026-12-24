// check-style.test.js — check-style.mjs: changed-line rule checks and diff parsing.
import test from "node:test";
import assert from "node:assert/strict";
import { checkAddedLine, checkFileSize, parseAddedLines } from "../../../scripts/check-style.mjs";

test("process.env outside config is flagged; config and home are allowed", () => {
  assert.equal(checkAddedLine("src/tools/stale.js", "const d = process.env.WINCH_DAYS;").length, 1);
  assert.equal(checkAddedLine("src/config.js", "process.env.WINCH_DAYS").length, 0);
  assert.equal(checkAddedLine("src/home.js", "return process.env.HOME;").length, 0);
  assert.equal(checkAddedLine("test/unit/x.test.js", "process.env.X").length, 0);
});

test("SQL outside src/store is flagged; the store and plugin packages are allowed", () => {
  assert.equal(checkAddedLine("src/stale.js", "const rows = db.prepare(`SELECT 1`);").length, 1);
  assert.equal(checkAddedLine("src/cli/items.js", 'q = "INSERT INTO items VALUES (1)"').length, 1);
  assert.equal(checkAddedLine("src/store/items.js", "db.prepare('SELECT 1')").length, 0);
  assert.equal(checkAddedLine("plugins/server/github/winch/store.js", "db.prepare('SELECT 1')").length, 0);
});

test("empty catches and history comments are flagged; ordinary comments pass", () => {
  assert.equal(checkAddedLine("src/tools/x.js", "try { go(); } catch {}").length, 1);
  assert.equal(checkAddedLine("src/tools/x.js", "// fixes #204 previously it did this").length, 1);
  assert.equal(checkAddedLine("src/tools/x.js", "// invariant: the lease never outlives the attempt").length, 0);
});

test("file size: growth past the limit is flagged, exempt and stable files pass", () => {
  assert.equal(checkFileSize("src/tools/definitions.js", 523, 538).length, 0);
  assert.equal(checkFileSize("src/store/schema.js", 454, 460).length, 0);
  assert.equal(checkFileSize("src/tools/new.js", null, 301).length, 1);
  assert.equal(checkFileSize("src/tools/big.js", 400, 410).length, 1);
  assert.equal(checkFileSize("src/tools/big.js", 400, 400).length, 0);
  assert.equal(checkFileSize("src/tools/small.js", 200, 299).length, 0);
});

test("parseAddedLines maps added lines to their file and skips context", () => {
  const diff = [
    "diff --git a/src/a.js b/src/a.js",
    "--- a/src/a.js",
    "+++ b/src/a.js",
    "@@ -1 +1 @@",
    "-old",
    "+const x = 1;",
    "diff --git a/src/b.js b/src/b.js",
    "--- a/src/b.js",
    "+++ b/src/b.js",
    "@@ -1,2 +1,2 @@",
    " context",
    "+const y = 2;",
  ].join("\n");
  const added = parseAddedLines(diff);
  assert.deepEqual(added.get("src/a.js"), ["const x = 1;"]);
  assert.deepEqual(added.get("src/b.js"), ["const y = 2;"]);
  assert.equal(added.size, 2);
});
