import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lastGoodPath } from "../../../../src/permissions/common.js";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { createRuntimeToolSurface } from "../../../../src/tools/tool-surface.js";
import {
  PermissionsManager,
  createPermissionsManager,
  loadPermissionsForCli,
} from "../../../../src/permissions/lifecycle.js";

const FIXED = () => new Date("2026-12-15T15:03:00Z");
const SURFACE = createRuntimeToolSurface({ capabilities: CAPABILITIES });

function tempDir(t, prefix = "winch-profiles-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

test("createPermissionsManager returns a manager with the configured path", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "permissions.yaml");
  const manager = createPermissionsManager({ filePath: file, clock: FIXED, surface: SURFACE });
  t.after(() => manager.close());
  assert.ok(manager instanceof PermissionsManager);
  assert.equal(manager.filePath, file);
  assert.equal(manager.loaded, false);
  assert.equal(manager.snapshot, null);
});

test("warning comments are appended once before last-good refresh and watcher self-writes are ignored", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "permissions.yaml");
  fs.writeFileSync(file, `profiles:
  p:
    tools:
      backlog_capability_prepare:
        repo:
          checkout:
            allowValues:
              force: [false]
            denyValues:
              force: [true]
`);
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const manager = new PermissionsManager({ filePath: file, logger, clock: FIXED, watchIntervalMs: 50, surface: SURFACE });
  t.after(() => manager.close());
  const started = manager.start();
  assert.equal(started.mode, "loaded");
  const active = fs.readFileSync(file, "utf8");
  assert.match(active, /# --- winch warning at 2026-12-15T15:03:00Z ---/);
  assert.equal((active.match(/# --- winch warning/g) ?? []).length, 1);
  assert.equal(fs.readFileSync(lastGoodPath(file), "utf8"), active);
  assert.ok(logs.some((line) => line.includes("deny wins:")));
  const reloadsBefore = logs.filter((line) => line.includes("permissions loaded")).length;
  manager.check();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(logs.filter((line) => line.includes("permissions loaded")).length, reloadsBefore, "self-write does not reload");
});

test("ask warnings are appended once as YAML comments without rejecting the profile", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "permissions.yaml");
  fs.writeFileSync(file, `profiles:
  p:
    tools:
      backlog_get: {}
    ask:
      backlog_plan: true
      backlog_get: nope
`);
  const manager = new PermissionsManager({ filePath: file, logger: null, clock: FIXED, surface: SURFACE });
  t.after(() => manager.close());
  const started = manager.start();
  assert.equal(started.mode, "loaded");
  const active = fs.readFileSync(file, "utf8");
  assert.match(active, /# profiles\.p\.ask\.backlog_plan: tool "backlog_plan" is not granted/);
  assert.match(active, /# profiles\.p\.ask\.backlog_get: direct tool ask for backlog_get must be true or false/);
  const warningsBefore = (active.match(/# --- winch warning/g) ?? []).length;
  assert.ok(warningsBefore >= 1);
  manager.check();
  assert.equal(fs.readFileSync(file, "utf8"), active);
  assert.equal(manager.snapshot.profiles.get("p").ask.size, 0);
});

test("startup invalid without last-good refuses and leaves a rejected copy with line and column", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "permissions.yaml");
  const body = "profiles:\n  worker:\n    tools:\n      backlog_typo: {}\n";
  fs.writeFileSync(file, body);
  const manager = new PermissionsManager({ filePath: file, logger: null, clock: FIXED, surface: SURFACE });
  assert.throws(() => manager.start(), /refused permissions file/);
  assert.equal(fs.existsSync(file), false, "invalid active file was renamed");
  const rejected = fs.readdirSync(dir).find((name) => name.endsWith(".rejected"));
  assert.equal(rejected, "permissions.yaml.20261215T150300Z.rejected");
  const text = fs.readFileSync(path.join(dir, rejected), "utf8");
  assert.ok(text.startsWith(body), "original body bytes preserved");
  assert.match(text, /# --- winch rejected this file at 2026-12-15T15:03:00Z ---/);
  assert.match(text, /# error: profiles\.worker\.tools\.backlog_typo: unknown tool \(pattern matched nothing\)/);
  assert.match(text, /# at: line 4, column 7/);
  assert.match(text, /# fix: correct the file/);
});

test("invalid startup with last-good restores it and serves; rejected copies never overwrite", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "permissions.yaml");
  fs.writeFileSync(file, `profiles:
  p:
    tools:
      backlog_get: {}
`);
  const first = new PermissionsManager({ filePath: file, logger: null, clock: FIXED, surface: SURFACE });
  first.start();
  first.close();
  const lastGood = fs.readFileSync(lastGoodPath(file), "utf8");
  fs.writeFileSync(file, "profiles:\n  p:\n    tools:\n      missing_tool: {}\n");
  const second = new PermissionsManager({ filePath: file, logger: null, clock: FIXED, surface: SURFACE });
  t.after(() => second.close());
  const result = second.start();
  assert.equal(result.mode, "last-good");
  assert.equal(fs.readFileSync(file, "utf8"), lastGood);
  const rejected = fs.readdirSync(dir).filter((name) => name.endsWith(".rejected"));
  assert.equal(rejected.length, 1);
  // A second bad file in the same second gets a distinct rejected name.
  fs.writeFileSync(file, "profiles: {}\n");
  second.check();
  const rejected2 = fs.readdirSync(dir).filter((name) => name.endsWith(".rejected"));
  assert.equal(rejected2.length, 2);
  assert.equal(fs.readFileSync(file, "utf8"), lastGood);
});

test("reload swaps a valid snapshot, rejects bad edits and keeps serving last-good", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "permissions.yaml");
  fs.writeFileSync(file, `profiles:
  p:
    tools:
      backlog_get: {}
`);
  const manager = new PermissionsManager({ filePath: file, logger: null, clock: FIXED, watchIntervalMs: 50, surface: SURFACE });
  t.after(() => manager.close());
  manager.start();
  assert.equal(manager.snapshot.profiles.has("p"), true);

  fs.writeFileSync(file, `profiles:
  q:
    tools:
      backlog_claim: {}
`);
  assert.equal(
    await waitFor(() => manager.snapshot.profiles.has("q")),
    true,
  );

  fs.writeFileSync(file, "profiles:\n  p:\n    tools:\n      nope: {}\n");
  assert.equal(
    await waitFor(() => fs.readdirSync(dir).some((name) => name.endsWith(".rejected"))),
    true,
  );
  assert.equal(manager.snapshot.profiles.has("q"), true, "old snapshot stays active");
  assert.equal(fs.readFileSync(file, "utf8"), fs.readFileSync(lastGoodPath(file), "utf8"));
  const rejected = fs.readdirSync(dir).filter((name) => name.endsWith(".rejected"));
  assert.equal(rejected.length, 1);
});

test("watcher starts when the fixed path is absent and loads a file created later", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "permissions.yaml");
  const manager = new PermissionsManager({ filePath: file, logger: null, clock: FIXED, watchIntervalMs: 50, surface: SURFACE });
  t.after(() => manager.close());
  const started = manager.start();
  assert.equal(started.mode, "absent");
  assert.equal(manager.loaded, false);
  fs.writeFileSync(file, `profiles:
  p:
    tools:
      backlog_get: {}
`);
  assert.equal(await waitFor(() => manager.loaded), true);
  assert.deepEqual(manager.snapshot.profileNames, ["p"]);
});

test("CLI loader refuses absent active file even with last-good, and falls back on invalid YAML", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "permissions.yaml");
  fs.writeFileSync(lastGoodPath(file), `profiles:
  p:
    tools:
      backlog_get: {}
`);
  assert.throws(() => loadPermissionsForCli({ filePath: file, logger: null, clock: FIXED, surface: SURFACE }), /permissions file not found/);

  fs.writeFileSync(file, "profiles:\n  q:\n    tools:\n      nope: {}\n");
  const snapshot = loadPermissionsForCli({ filePath: file, logger: null, clock: FIXED, surface: SURFACE });
  assert.equal(snapshot.profiles.has("p"), true);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith(".rejected")).length, 1);
});

test("permissions manager and CLI loader refuse to run without an explicit tool surface", () => {
  assert.throws(() => new PermissionsManager({ filePath: "/tmp/none.yaml" }), /requires a tool grant surface/);
  assert.throws(() => loadPermissionsForCli({ filePath: "/tmp/none.yaml" }), /requires a tool grant surface/);
});
