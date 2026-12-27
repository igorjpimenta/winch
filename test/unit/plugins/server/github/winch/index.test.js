import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import plugin, { diagnose, version } from "../../../../../../plugins/server/github/winch/index.js";
import { VERSION } from "../../../../../../src/index.js";
import { VERSION as PLUGIN_VERSION } from "../../../../../../plugins/server/github/winch/version.js";
import { migrations } from "../../../../../../plugins/server/github/winch/migrations.js";
import { acquireLease, readSyncLease } from "../../../../../../plugins/server/github/winch/poll.js";
import { HOST, parseTokenKey, writeTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import {
  TOKEN_KEY,
  makePluginStore,
  response,
  tempDir,
  withEnv,
} from "./_helpers.js";

function memoryWriter() {
  const chunks = [];
  return { write(t) { chunks.push(String(t)); }, toString() { return chunks.join(""); } };
}

test("plugin metadata pins the package.json version to migrations", () => {
  const packageVersion = JSON.parse(
    readFileSync(path.join(import.meta.dirname, "../../../../../../plugins/server/github/winch/package.json"), "utf8"),
  ).version;
  assert.equal(version, packageVersion);
  assert.equal(version, PLUGIN_VERSION);
  assert.equal(plugin.name, "github");
  assert.equal(plugin.version, version);
  assert.equal(typeof plugin.register, "function");
  assert.equal(typeof plugin.diagnose, "function");
  assert.deepEqual(migrations.map((m) => m.id), ["0000_github_tokens", "0001_github_pull_requests", "0002_github_sync"]);
});

test("makePluginStore applies plugin migrations once and records them in plugin_migrations", async (t) => {
  const { store } = await makePluginStore(t);
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
  for (const table of ["github_tokens", "github_pull_requests", "github_sync_cursors", "github_poll_leases"]) {
    assert.ok(tables.includes(table), table);
  }
  const rows = store.db.prepare("SELECT migration_id, checksum FROM plugin_migrations WHERE plugin='github' ORDER BY migration_id").all();
  assert.deepEqual(rows.map((r) => r.migration_id), migrations.map((m) => m.id));
  assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.checksum)));
});

async function runStatusCommand(store, command) {
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const code = await command(["status"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    openStore: () => ({ ...store, close() {} }),
    stdout,
    stderr,
  });
  return { code, stdout: stdout.toString(), stderr: stderr.toString() };
}

function recordingApi(calls) {
  return {
    coreVersion: VERSION,
    pluginInfo: { name: "github", version, installedVersion: version, packageName: "@igorjpimenta/winch-github" },
    registerMigrations(value) { calls.migrations = value; },
    extendCapability(name, extension) { calls.extension = { name, extension }; },
    registerCommands(ns, fn) { calls.commandNs = ns; calls.command = fn; },
    registerServerTask(name, fn) { calls.taskName = name; calls.task = fn; },
  };
}

async function assertDiagnose(dbPath, env, expected) {
  assert.deepEqual(await diagnose({ env, dbPath }), expected);
}

test("register wires migrations, repo extension, github command and sync task", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_POLL_MS: "60000", WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const calls = { migrations: null, extension: null, commandNs: null, command: null, taskName: null, task: null };
  plugin.register(recordingApi(calls));
  assert.equal(calls.migrations, migrations);
  assert.equal(calls.extension.name, "repo");
  assert.deepEqual(Object.keys(calls.extension.extension.verbs), ["create", "push", "pr_open", "sync"]);
  assert.equal(typeof calls.extension.extension.actions.create, "function");
  assert.equal(typeof calls.extension.extension.actions.pr_open, "function");
  assert.equal(typeof calls.extension.extension.read, "function");
  assert.equal(calls.commandNs, "github");
  assert.equal(calls.taskName, "github.sync");

  const { code, stdout, stderr } = await runStatusCommand(store, calls.command);
  assert.equal(code, 0, stderr);
  const data = JSON.parse(stdout);
  assert.equal(data.plugin.coreVersion, VERSION);
  assert.equal(data.plugin.version, version);
  assert.equal(data.plugin.packageName, "@igorjpimenta/winch-github");

  acquireLease({ store, owner: "other", ttlMs: 60_000, at: Date.now() });
  withEnv(t, { WINCH_GITHUB_POLL_MS: "10", WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const handle = calls.task({ store, logger: null, signal: undefined });
  assert.equal(handle.active, true);
  assert.equal(readSyncLease(store).owner, "other");
  await handle.stop();
  assert.equal(readSyncLease(store).owner, "other");
});

test("register refuses mismatched core, missing API and invalid poll configuration", async (t) => {
  assert.throws(() => plugin.register(null), /registration API is missing coreVersion/);
  assert.throws(() => plugin.register({}), /registration API is missing coreVersion/);
  assert.throws(
    () => plugin.register({ coreVersion: "1999.01.01", pluginInfo: {} }),
    /imported core is .*core dependency differs from running core/,
  );
  withEnv(t, { WINCH_GITHUB_POLL_MS: "-3" });
  const api = {
    coreVersion: VERSION,
    registerMigrations() {}, extendCapability() {}, registerCommands() {}, registerServerTask() {},
  };
  assert.throws(() => plugin.register(api), /WINCH_GITHUB_POLL_MS/);
});

test("diagnose evaluates token/key state from a read-only database", async (t) => {
  const { store, dbPath } = await makePluginStore(t);
  await assertDiagnose(dbPath, {}, { disabled: true, reason: "token_key_missing", connected: false });
  await assertDiagnose(dbPath, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, { disabled: true, reason: "unauthenticated", connected: false });

  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const token = "gho_diagnose_token";
  writeTokenRow(store, { token, accountLogin: "octocat", keyInfo });
  await assertDiagnose(dbPath, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, { disabled: false, reason: null, connected: true });
  const otherKey = "22".repeat(32);
  await assertDiagnose(dbPath, { WINCH_GITHUB_TOKEN_KEY: otherKey }, { disabled: true, reason: "token_undecryptable", connected: false });
  store.db.prepare("UPDATE github_tokens SET token_ciphertext=? WHERE host=?").run("AAAA", HOST);
  await assertDiagnose(dbPath, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, { disabled: true, reason: "token_undecryptable", connected: false });
  writeTokenRow(store, { token, accountLogin: "octocat", keyInfo });
  store.db.prepare("UPDATE github_tokens SET invalidated_at=?, invalidated_reason=? WHERE host=?").run(1234, "token_rejected", HOST);
  await assertDiagnose(dbPath, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, { disabled: true, reason: "token_rejected", connected: false });
  await assertDiagnose(path.join(tempDir(t), "missing.sqlite"), { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, { disabled: true, reason: "unauthenticated", connected: false });
});

test("diagnose tolerates a corrupt database file and missing github_tokens table", async (t) => {
  const dir = tempDir(t);
  const corrupt = path.join(dir, "corrupt.sqlite");
  writeFileSync(corrupt, "not a sqlite database");
  assert.deepEqual(await diagnose({ env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, dbPath: corrupt }), {
    disabled: true, reason: "unauthenticated", connected: false,
  });
  const empty = path.join(dir, "empty.sqlite");
  const { createStore } = await import("../../../../../../src/store/index.js");
  const store = createStore({ dbPath: empty });
  assert.deepEqual(await diagnose({ env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, dbPath: empty }), {
    disabled: true, reason: "unauthenticated", connected: false,
  });
  store.close();
});

test("core doctor reports disabled credential state informationally without failing version checks", async (t) => {
  const { home, dbPath } = await makePluginStore(t);
  const { runDoctor } = await import("../../../../../../src/plugins/doctor.js");
  const plain = await runDoctor({ home, dbPath, env: {}, coreVersion: VERSION });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  const cred = plain.checks.find((c) => c.kind === "credential");
  assert.equal(cred.status, "disabled");
  assert.equal(cred.disabled, true);
  assert.equal(cred.reason, "token_key_missing");
  assert.equal(cred.ok, true);
  assert.equal(plain.checks.find((c) => c.kind === "plugin").status, "ok");

  const fixed = await runDoctor({ home, dbPath, env: {}, coreVersion: VERSION, fix: true });
  assert.equal(fixed.ok, true);
  assert.deepEqual(fixed.fixed, []);
  assert.deepEqual(fixed.unresolved, []);
});
