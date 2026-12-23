// check-unit-mirrors.test.js — check-unit-mirrors.mjs: unit-test mirror policy lookup and violations.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findMirrorViolations } from "../../../scripts/check-unit-mirrors.mjs";

function fixture(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), "winch-mirror-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of files) {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "");
  }
  return root;
}

test("a unit test with its matching .js or .mjs source passes", (t) => {
  const root = fixture(t, [
    "package.json",
    "src/store/items.js",
    "test/unit/src/store/items.test.js",
    "scripts/check-calver.mjs",
    "test/unit/scripts/check-calver.test.js",
    "test/unit/package.test.js",
  ]);
  assert.deepEqual(findMirrorViolations(root), []);
});

test("a unit test with no mirrored source is reported", (t) => {
  const root = fixture(t, [
    "package.json",
    "test/unit/src/store/missing.test.js",
    "test/unit/plugins/adapters/parity.test.js",
  ]);
  assert.deepEqual(findMirrorViolations(root), [
    { test: "test/unit/plugins/adapters/parity.test.js", source: "plugins/adapters/parity.js or plugins/adapters/parity.mjs" },
    { test: "test/unit/src/store/missing.test.js", source: "src/store/missing.js or src/store/missing.mjs" },
  ]);
});

test("the TUI package mirrors TypeScript sources", (t) => {
  const root = fixture(t, [
    "package.json",
    "plugins/server/tui/winch/src/state/viewModel.ts",
    "test/unit/plugins/server/tui/winch/src/state/viewModel.test.js",
  ]);
  assert.deepEqual(findMirrorViolations(root), []);
});

test("non-test fixture files are ignored", (t) => {
  const root = fixture(t, [
    "package.json",
    "test/unit/src/tools/_harness.js",
    "test/unit/src/tools/_helpers.js",
  ]);
  assert.deepEqual(findMirrorViolations(root), []);
});
