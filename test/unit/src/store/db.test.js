import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { openDatabase } from "../../../../src/store/db.js";
import * as schema from "../../../../src/store/schema.js";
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
  // Close before removing: Windows refuses to unlink an open file (EBUSY),
  // and after() hooks run in registration order — the rm hook registered
  // below would otherwise fire first.
  t.after(() => {
    try { second.sqlite.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  const first = openDatabase({ dbPath, logger: {} });
  first.sqlite.prepare("INSERT INTO items(id, kind, title, created_at) VALUES ('ITM-1', 'epic', 'E', 1)").run();
  first.sqlite.prepare(
    "INSERT INTO item_state(item_id, revision, status, state_json, updated_at) VALUES ('ITM-1', 0, 'backlog', '{}', 1)"
  ).run();
  const migrations = first.sqlite.prepare("SELECT COUNT(*) AS n FROM __drizzle_migrations").get().n;
  first.sqlite.close();

  const second = openDatabase({ dbPath });
  assert.equal(second.sqlite.prepare("SELECT COUNT(*) AS n FROM __drizzle_migrations").get().n, migrations);
  assert.equal(second.sqlite.prepare("SELECT title FROM items WHERE id='ITM-1'").get().title, "E");
});

test("openDatabase maps retired execution kinds to manual when migrating", (t) => {
  const { dir, dbPath } = tempDb("winch-db-execution-kinds-");
  // Close before removing — see the note on the reopen test above.
  t.after(() => {
    try { sqlite.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const migrationsDir = path.join(dir, "migrations");
  cpSync(path.resolve(import.meta.dirname, "../../../../.migrations"), migrationsDir, { recursive: true });
  const journalPath = path.join(migrationsDir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  while (journal.entries.at(-1)?.tag !== "0020_tool_events") {
    const last = journal.entries.pop();
    rmSync(path.join(migrationsDir, `${last.tag}.sql`));
  }
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));

  const legacy = new Database(dbPath);
  migrate(drizzle(legacy, { schema }), { migrationsFolder: migrationsDir });
  for (const [id, kind] of [["ITM-cli", "cli"], ["ITM-subagent", "subagent"], ["ITM-pipeclaw", "pipeclaw"], ["ITM-gate", "gate"]]) {
    legacy.prepare("INSERT INTO items(id, kind, title, execution_kind, created_at) VALUES (?, 'epic', 'E', ?, 1)").run(id, kind);
  }
  legacy.close();

  const { sqlite } = openDatabase({ dbPath });
  assert.deepEqual(
    sqlite.prepare("SELECT id, execution_kind FROM items ORDER BY id").all(),
    [
      { id: "ITM-cli", execution_kind: "manual" },
      { id: "ITM-gate", execution_kind: "gate" },
      { id: "ITM-pipeclaw", execution_kind: "manual" },
      { id: "ITM-subagent", execution_kind: "manual" },
    ],
  );
  assert.throws(
    () => sqlite.prepare("INSERT INTO items(id, kind, title, execution_kind, created_at) VALUES ('ITM-stale', 'epic', 'E', 'pipeclaw', 1)").run(),
    /CHECK constraint failed/,
  );
});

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

function beforeApprovalMigration(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "winch-migrations-approvals-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "db.sqlite");
  const migrationsFolder = path.join(dir, "migrations");
  cpSync(migrations, migrationsFolder, { recursive: true });
  const journalPath = path.join(migrationsFolder, journalName);
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter(({ tag }) => tag < "0022_approvals");
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));

  const sqlite = new Database(dbPath);
  try {
    migrate(drizzle(sqlite), { migrationsFolder });
    sqlite.prepare(
      "INSERT INTO items(id, kind, parent_id, title, execution_kind, created_at) VALUES ('ITM-epic', 'epic', NULL, 'E', 'manual', 1000)",
    ).run();
    sqlite.prepare(
      "INSERT INTO item_state(item_id, revision, status, state_json, assignee_harness, assignee_agent, updated_at) VALUES ('ITM-epic', 1, 'blocked', '{\"wait\":{\"kind\":\"gate\"}}', 'test', 'worker', 1000)",
    ).run();
    sqlite.prepare(`
      INSERT INTO admission_queue(id, kind, item_id, harness, agent_id, status, event_id, created_at)
      VALUES ('ADM-legacy', 'task', 'ITM-epic', 'test', 'worker', 'queued', 7, 1000)
    `).run();
  } finally {
    sqlite.close();
  }
  return dbPath;
}

test("approvals migration preserves pre-existing items and admissions while adding the new tables and kinds", (t) => {
  const dbPath = beforeApprovalMigration(t);
  const { sqlite } = openDatabase({ dbPath });
  try {
    for (const name of ["mcp_tokens", "mcp_runtime_endpoints", "tool_approvals"]) {
      assert.ok(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name), `${name} exists`);
    }
    const epic = sqlite.prepare("SELECT id, kind, title, execution_kind FROM items WHERE id='ITM-epic'").get();
    assert.deepEqual(epic, { id: "ITM-epic", kind: "epic", title: "E", execution_kind: "manual" });
    const state = sqlite.prepare("SELECT status, state_json, assignee_harness, assignee_agent FROM item_state WHERE item_id='ITM-epic'").get();
    assert.deepEqual(state, { status: "blocked", state_json: '{"wait":{"kind":"gate"}}', assignee_harness: "test", assignee_agent: "worker" });
    const admission = sqlite.prepare("SELECT id, kind, item_id, status, event_id FROM admission_queue WHERE id='ADM-legacy'").get();
    assert.deepEqual(admission, { id: "ADM-legacy", kind: "task", item_id: "ITM-epic", status: "queued", event_id: 7 });

    sqlite.prepare(
      "INSERT INTO items(id, kind, parent_id, title, execution_kind, created_at) VALUES ('ITM-approval', 'task', NULL, 'Approval', 'approval', 2000)",
    ).run();
    sqlite.prepare(
      "INSERT INTO admission_queue(id, kind, item_id, harness, agent_id, status, created_at) VALUES ('ADM-poll', 'poll', 'ITM-epic', 'planner', 'planner', 'queued', 2000)",
    ).run();
    assert.equal(sqlite.prepare("SELECT execution_kind FROM items WHERE id='ITM-approval'").get().execution_kind, "approval");
    assert.equal(sqlite.prepare("SELECT kind FROM admission_queue WHERE id='ADM-poll'").get().kind, "poll");
    assert.throws(
      () => sqlite.prepare(
        "INSERT INTO admission_queue(id, kind, item_id, harness, agent_id, status, created_at) VALUES ('ADM-bad', 'bogus', 'ITM-epic', 'test', 'planner', 'queued', 2000)",
      ).run(),
      /CHECK constraint failed/,
    );
    assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE name IN ('__new_items','__new_admission_queue')").get(), undefined);
  } finally {
    sqlite.close();
  }
});
