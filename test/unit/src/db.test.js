import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { openDatabase } from "../../../src/db.js";

const migrations = path.resolve(import.meta.dirname, "../../../.migrations");
const journalName = "meta/_journal.json";

function beforeRepoWorktrees(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "winch-migrations-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "db.sqlite");
  const migrationsFolder = path.join(dir, "migrations");
  cpSync(migrations, migrationsFolder, { recursive: true });
  const journalPath = path.join(migrationsFolder, journalName);
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter(({ tag }) => tag < "0018_repo_worktrees");
  writeFileSync(journalPath, JSON.stringify(journal));

  const sqlite = new Database(dbPath);
  try {
    migrate(drizzle(sqlite), { migrationsFolder });
  } finally {
    sqlite.close();
  }
  return dbPath;
}

test("reports an incompatible migration history without changing the store", (t) => {
  const dbPath = beforeRepoWorktrees(t);
  const old = new Database(dbPath);
  old.exec("CREATE TABLE repos (id TEXT PRIMARY KEY, url TEXT NOT NULL)");
  old.prepare("INSERT INTO repos VALUES (?, ?)").run("legacy", "fixture");
  old.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
    .run("legacy-fixture", 1796859412074);
  const journalMode = old.pragma("journal_mode", { simple: true });
  const history = old.prepare("SELECT * FROM __drizzle_migrations ORDER BY id").all();
  old.close();

  assert.throws(() => openDatabase({ dbPath }), /incompatible migration history.*1796859412074.*0018_repo_worktrees/i);
  const untouched = new Database(dbPath, { readonly: true });
  try {
    assert.equal(untouched.pragma("journal_mode", { simple: true }), journalMode);
    assert.deepEqual(untouched.prepare("SELECT * FROM repos").all(), [{ id: "legacy", url: "fixture" }]);
    assert.deepEqual(untouched.prepare("SELECT * FROM __drizzle_migrations ORDER BY id").all(), history);
    assert.equal(untouched.prepare("SELECT 1 FROM sqlite_master WHERE name = 'repo_checkouts'").get(), undefined);
  } finally {
    untouched.close();
  }
});

test("upgrades a store with a compatible migration history", (t) => {
  const dbPath = beforeRepoWorktrees(t);
  const { sqlite } = openDatabase({ dbPath });
  try {
    assert.deepEqual(sqlite.prepare("SELECT * FROM repos").all(), []);
    assert.deepEqual(sqlite.prepare("SELECT * FROM repo_checkouts").all(), []);
    assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
  } finally {
    sqlite.close();
  }
});


test("reopens an already migrated store with an older journal entry", (t) => {
  const dbPath = beforeRepoWorktrees(t);
  const { sqlite } = openDatabase({ dbPath });
  sqlite.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
    .run("legacy-fixture", 1796859412074);
  sqlite.close();

  const { sqlite: reopened } = openDatabase({ dbPath });
  try {
    assert.deepEqual(reopened.prepare("SELECT * FROM repo_checkouts").all(), []);
  } finally {
    reopened.close();
  }
});
