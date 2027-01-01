import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = path.join(import.meta.dirname, "..", "..", "..", "..");

function baseEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("WINCH_")) delete env[key];
  return env;
}

function runDbWithEnv(dbPath, env, ...args) {
  return spawnSync(process.execPath, [path.join(root, "bin/winch.js"), ...args], {
    encoding: "utf8",
    env: { ...baseEnv(), WINCH_DB: dbPath, ...env },
  });
}

test("profile token add refuses an absent active permissions file even with last-good", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    const winch = path.join(dir, ".winch");
    mkdirSync(winch, { recursive: true });
    writeFileSync(
      path.join(winch, "permissions.yaml.last-good"),
      "profiles:\n  planner:\n    tools:\n      backlog_get: {}\n",
    );
    const r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "add", "--profile", "planner");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /permissions file not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("profile token add validates one profile, prints the secret once and refreshes last-good", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    const winch = path.join(dir, ".winch");
    mkdirSync(winch, { recursive: true });
    const file = path.join(winch, "permissions.yaml");
    const yaml = "profiles:\n  planner:\n    tools:\n      backlog_get: {}\n";
    writeFileSync(file, yaml);

    let r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "add", "--profile", "planner", "--profile", "planner");
    assert.equal(r.status, 2);
    assert.match(r.stderr, /repeat|exactly one/);
    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "add");
    assert.equal(r.status, 2);
    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "add", "--profile", "ghost");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unknown profile: ghost/);

    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "add", "--profile", "planner", "--name", "laptop");
    assert.equal(r.status, 0);
    const created = JSON.parse(r.stdout);
    assert.match(created.token, /^wmcp_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.profile, "planner");
    assert.equal(created.name, "laptop");
    assert.equal(existsSync(`${file}.last-good`), true);
    assert.equal(readFileSync(`${file}.last-good`, "utf8"), readFileSync(file, "utf8"));

    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "list");
    assert.equal(r.status, 0);
    const rows = JSON.parse(r.stdout);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, created.id);
    assert.equal(rows[0].profile, "planner");
    assert.equal(JSON.stringify(rows).includes(created.token), false);
    assert.equal(JSON.stringify(rows).includes("tokenHash"), false);

    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "revoke", created.id);
    assert.equal(r.status, 0);
    assert.ok(JSON.parse(r.stdout).revokedAt > 0);
    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "list");
    assert.ok(JSON.parse(r.stdout)[0].revokedAt > 0);
    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "revoke", created.id);
    assert.equal(r.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("profile token add rejects invalid YAML, falls back to last-good and applies conflict warnings", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    const winch = path.join(dir, ".winch");
    mkdirSync(winch, { recursive: true });
    const file = path.join(winch, "permissions.yaml");
    writeFileSync(file, "profiles:\n  planner:\n    tools:\n      backlog_get: {}\n");
    let r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "add", "--profile", "planner");
    assert.equal(r.status, 0);
    const good = readFileSync(`${file}.last-good`, "utf8");

    writeFileSync(file, "profiles:\n  planner:\n    tools:\n      missing: {}\n");
    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "add", "--profile", "planner");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(file, "utf8"), good);
    assert.ok(readdirSync(winch).some((name) => name.endsWith(".rejected")));

    rmSync(`${file}.last-good`, { force: true });
    writeFileSync(file, "profiles: {}\n");
    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "add", "--profile", "planner");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refused permissions file/);

    rmSync(file, { force: true });
    writeFileSync(file, `profiles:
  worker:
    tools:
      backlog_capability_prepare:
        repo:
          checkout:
            allowValues:
              force: [false]
            denyValues:
              force: [true]
`);
    r = runDbWithEnv(db, { HOME: dir }, "profile", "token", "add", "--profile", "worker");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /deny wins:/);
    const active = readFileSync(file, "utf8");
    assert.match(active, /# --- winch warning at/);
    assert.equal(readFileSync(`${file}.last-good`, "utf8"), active);
    assert.equal(existsSync(`${file}.last-good`), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
