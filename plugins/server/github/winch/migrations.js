// migrations.js — loads the drizzle-kit generated .migrations journal so the
// core plugin migration runner applies the plugin's SQL files in order.

import fs from "node:fs";
import path from "node:path";

export const PLUGIN_VERSION = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "package.json"), "utf8")
).version;

const MIGRATIONS_FOLDER = path.join(import.meta.dirname, ".migrations");

function readMigrations() {
  const journalPath = path.join(MIGRATIONS_FOLDER, "meta", "_journal.json");
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  return journal.entries.map((entry) => ({
    id: entry.tag,
    sql: fs.readFileSync(path.join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), "utf8"),
  }));
}

export const migrations = readMigrations();
