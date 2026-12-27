// db.js — the better-sqlite3 connection and Drizzle client. Schema changes
// are generated into .migrations/ from src/store/schema.js and applied here on open.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "./schema.js";

const MIGRATIONS_FOLDER = path.join(import.meta.dirname, "..", "..", ".migrations");

function journalEntries() {
  const journalPath = path.join(MIGRATIONS_FOLDER, "meta/_journal.json");
  let entries;
  try {
    ({ entries } = JSON.parse(readFileSync(journalPath, "utf8")));
    if (!Array.isArray(entries)) throw new Error("expected an entries array");
  } catch (error) {
    throw new Error(`winch: cannot read shipped migration journal ${journalPath}: ${error.message}`, {
      cause: error,
    });
  }
  return entries;
}

function checkMigrationHistory(sqlite) {
  const table = sqlite.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
  ).get();
  if (!table) return;

  const entries = journalEntries();
  const applied = new Set(sqlite.prepare("SELECT created_at FROM __drizzle_migrations").pluck().all());
  const firstMissing = entries.find(({ when }) => !applied.has(when));
  // Historical entries are harmless once every migration in this release is recorded.
  if (!firstMissing) return;

  const known = new Set(entries.map(({ when }) => when));
  const foreign = [...applied].find((when) => !known.has(when));
  if (foreign !== undefined) {
    const timestamp = Number.isSafeInteger(foreign)
      ? foreign
      : `${JSON.stringify(String(foreign).slice(0, 80))} (${foreign === null ? "null" : typeof foreign})`;
    throw new Error(
      `winch: incompatible migration history: unrecognized applied timestamp ${timestamp}; ` +
      `first unrecorded migration is ${firstMissing.tag}. Back up the database and use the Winch version that last opened it.`,
    );
  }
}

// Migrations that rebuild a referenced table cannot run with enforcement on:
// SQLite ignores `PRAGMA foreign_keys=OFF` inside the migration transaction.
// Turn it off for the whole run, then prove the result is clean.
function runMigrations(sqlite, orm) {
  sqlite.exec("PRAGMA foreign_keys = OFF;");
  try {
    migrate(orm, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    sqlite.exec("PRAGMA foreign_keys = ON;");
  }
  const violations = sqlite.pragma("foreign_key_check");
  if (violations.length > 0) {
    throw new Error(`winch: migration left ${violations.length} foreign-key violation(s)`);
  }
}

export function openDatabase({ dbPath, logger } = {}) {
  const dir = path.dirname(dbPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const sqlite = new Database(dbPath);
  try {
    checkMigrationHistory(sqlite);
  } catch (error) {
    sqlite.close();
    throw error;
  }
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");

  const orm = drizzle(sqlite, { schema });
  runMigrations(sqlite, orm);

  logger?.info?.(`backlog: store ready at ${dbPath}`);
  return { sqlite, orm };
}
