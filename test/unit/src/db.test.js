import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createStore } from "../../../src/store/index.js";

test("a database that already holds the pre-0017 capabilities table still opens", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-db-"));
  const dbPath = path.join(dir, "store.sqlite");
  const legacy = new Database(dbPath);
  legacy.exec(`CREATE TABLE capabilities (
    name text PRIMARY KEY NOT NULL,
    enabled integer DEFAULT true NOT NULL,
    source text DEFAULT 'config' NOT NULL,
    config_json text DEFAULT '{}' NOT NULL,
    connection_id text,
    last_checked_at integer,
    last_error text,
    updated_at integer NOT NULL
  )`);
  legacy.close();

  const store = createStore({ dbPath });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const columns = store.db.prepare("PRAGMA table_info(capabilities)").all().map((c) => c.name);
  assert.deepEqual(columns, ["name", "enabled", "config_json", "updated_at"]);
  assert.deepEqual(store.db.prepare("SELECT name, enabled FROM capabilities").all(), [
    { name: "workspace", enabled: 1 },
  ]);
  assert.ok(store.db.prepare("SELECT name FROM sqlite_master WHERE name='workspaces'").get());
});
