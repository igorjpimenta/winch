import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { openDatabase } from "../../../../src/store/db.js";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const migrations = path.join(repoRoot, ".migrations");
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

test("reports a missing shipped journal without modifying an existing store", async (t) => {
  const dbPath = beforeRepoWorktrees(t);
  const before = readFileSync(dbPath);
  const packageDir = mkdtempSync(path.join(os.tmpdir(), "winch-package-"));
  t.after(() => rmSync(packageDir, { recursive: true, force: true }));

  const source = path.join(packageDir, "src/store");
  mkdirSync(source, { recursive: true });
  writeFileSync(path.join(packageDir, "package.json"), '{"type":"module"}');
  for (const name of ["db.js", "schema.js"]) {
    cpSync(path.join(repoRoot, "src/store", name), path.join(source, name));
  }
  symlinkSync(path.join(repoRoot, "node_modules"), path.join(packageDir, "node_modules"), "dir");

  const packaged = await import(pathToFileURL(path.join(source, "db.js")).href);
  assert.throws(
    () => packaged.openDatabase({ dbPath }),
    /cannot read shipped migration journal.*_journal\.json/,
  );
  assert.deepEqual(readFileSync(dbPath), before);
});

test("reports the value and type of an incompatible text timestamp", (t) => {
  const dbPath = beforeRepoWorktrees(t);
  const old = new Database(dbPath);
  old.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
    .run("legacy-fixture", "not-a-timestamp");
  old.close();

  assert.throws(
    () => openDatabase({ dbPath }),
    /incompatible migration history.*"not-a-timestamp" \(string\)/,
  );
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
