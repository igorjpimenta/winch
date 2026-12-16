import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { openDatabase } from "../../../../src/store/db.js";
import { tempDb } from "./_helpers.js";

test("openDatabase creates missing directories, migrates, and configures pragmas", (t) => {
  const { dir } = tempDb("winch-db-");
  const dbPath = path.join(dir, "nested", "deeper", "store.sqlite");
  const logs = [];
  const { sqlite, orm } = openDatabase({ dbPath, logger: { info: (message) => logs.push(message) } });
  t.after(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.ok(existsSync(dbPath));
  assert.ok(orm);
  assert.equal(sqlite.pragma("journal_mode", { simple: true }), "wal");
  assert.equal(sqlite.pragma("foreign_keys", { simple: true }), 1);
  assert.equal(sqlite.pragma("busy_timeout", { simple: true }), 5000);
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const name of ["items", "item_state", "attempts", "usage_events", "resume_deliveries"]) {
    assert.ok(tables.includes(name), `${name} exists`);
  }
  assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
  assert.deepEqual(logs, [`backlog: store ready at ${dbPath}`]);
});

test("openDatabase enforces foreign keys after opening", (t) => {
  const { dir, dbPath } = tempDb("winch-db-fk-");
  const { sqlite } = openDatabase({ dbPath });
  t.after(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.throws(
    () => sqlite.prepare(
      "INSERT INTO item_state(item_id, revision, status, state_json, updated_at) VALUES ('ITM-missing', 0, 'backlog', '{}', 1)"
    ).run(),
    /FOREIGN KEY constraint failed/,
  );
});

test("openDatabase tolerates a logger without info and reopens without duplicating migrations", (t) => {
  const { dir, dbPath } = tempDb("winch-db-reopen-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = openDatabase({ dbPath, logger: {} });
  first.sqlite.prepare("INSERT INTO items(id, kind, title, created_at) VALUES ('ITM-1', 'epic', 'E', 1)").run();
  first.sqlite.prepare(
    "INSERT INTO item_state(item_id, revision, status, state_json, updated_at) VALUES ('ITM-1', 0, 'backlog', '{}', 1)"
  ).run();
  const migrations = first.sqlite.prepare("SELECT COUNT(*) AS n FROM __drizzle_migrations").get().n;
  first.sqlite.close();

  const second = openDatabase({ dbPath });
  t.after(() => second.sqlite.close());
  assert.equal(second.sqlite.prepare("SELECT COUNT(*) AS n FROM __drizzle_migrations").get().n, migrations);
  assert.equal(second.sqlite.prepare("SELECT title FROM items WHERE id='ITM-1'").get().title, "E");
});
