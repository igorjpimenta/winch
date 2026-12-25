import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createStore } from "../../../../src/store/index.js";
import { hashMcpToken } from "../../../../src/store/mcp-tokens.js";
import { tempDb } from "./_helpers.js";

test("add returns a wmcp token once and stores only its SHA-256 hash", (t) => {
  const { dir, dbPath } = tempDb();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ dbPath });
  t.after(() => store.close());
  const created = store.mcpToken.add({ name: "laptop", profile: "worker" });
  assert.match(created.token, /^wmcp_[A-Za-z0-9_-]{43}$/);
  assert.match(created.id, /^MTK-/);
  assert.equal(created.profile, "worker");
  assert.equal(created.name, "laptop");
  assert.equal(created.revokedAt, null);

  const row = store.db.prepare("SELECT * FROM mcp_tokens WHERE id=?").get(created.id);
  assert.equal(row.token_hash, hashMcpToken(created.token));
  assert.equal(row.token_hash === created.token, false);
  assert.equal(JSON.stringify(row).includes(created.token), false);
  assert.ok(row.created_at > 0);
  assert.equal(row.revoked_at, null);
});

test("list redacts secrets and includes revoked rows", (t) => {
  const { dir, dbPath } = tempDb();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ dbPath });
  t.after(() => store.close());
  const a = store.mcpToken.add({ name: "a", profile: "planner" });
  const b = store.mcpToken.add({ profile: "worker" });
  assert.equal(store.mcpToken.revoke(a.id).revokedAt > 0, true);
  const rows = store.mcpToken.list();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.id).sort(), [a.id, b.id].sort());
  const listedA = rows.find((r) => r.id === a.id);
  assert.ok(listedA.revokedAt > 0);
  assert.equal(Object.hasOwn(listedA, "token"), false);
  assert.equal(Object.hasOwn(listedA, "tokenHash"), false);
  assert.equal(JSON.stringify(rows).includes(a.token), false);
  assert.equal(JSON.stringify(rows).includes(hashMcpToken(a.token)), false);
});

test("findByToken matches active rows and revocation takes effect immediately", (t) => {
  const { dir, dbPath } = tempDb();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ dbPath });
  t.after(() => store.close());
  const created = store.mcpToken.add({ name: "x", profile: "planner" });
  assert.equal(store.mcpToken.findByToken(created.token).profile, "planner");
  assert.equal(store.mcpToken.findByToken("wmcp_" + "A".repeat(43)), null);
  assert.equal(store.mcpToken.findByToken("not-a-token"), null);
  assert.ok(store.mcpToken.revoke(created.id));
  assert.equal(store.mcpToken.findByToken(created.token), null);
  assert.equal(store.mcpToken.revoke(created.id), null, "second revoke finds no active row");
});

test("add refuses a missing or empty profile name", (t) => {
  const { dir, dbPath } = tempDb();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ dbPath });
  t.after(() => store.close());
  assert.throws(() => store.mcpToken.add({ name: "x" }), /profile must be a non-empty string/);
  assert.throws(() => store.mcpToken.add({ profile: "" }), /profile must be a non-empty string/);
  assert.throws(() => store.mcpToken.add({ profile: "   " }), /profile must be a non-empty string/);
  assert.throws(() => store.mcpToken.add({ profile: 42 }), /profile must be a non-empty string/);
  assert.equal(store.mcpToken.list().length, 0);
});
