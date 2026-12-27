// migrations.js — plugin migration ledger and transactional application.
// Core owns plugin_migrations; a plugin's own tables are created only here.
// Applied ids must remain an unchanged prefix of the declared order: an
// unknown row, changed checksum, or inserted earlier id refuses startup.

import crypto from "node:crypto";

export function migrationChecksum(sql) {
  return crypto.createHash("sha256").update(String(sql)).digest("hex");
}

function verifyApplied(pluginName, declared, applied, manifestPath) {
  if (applied.length > declared.length) {
    throw new Error(`plugin ${pluginName}: migration ledger has ${applied.length} applied migration(s) but only ${declared.length} declared — downgrade refused`);
  }
  for (let i = 0; i < applied.length; i++) {
    const row = applied[i];
    const expected = declared[i];
    if (!expected) {
      throw new Error(`plugin ${pluginName}: applied migration ${JSON.stringify(row.migration_id)} is not declared`);
    }
    if (row.migration_id !== expected.id) {
      const known = declared.find((m) => m.id === row.migration_id);
      if (!known) {
        throw new Error(`plugin ${pluginName}: applied migration ${JSON.stringify(row.migration_id)} is unknown`);
      }
      throw new Error(`plugin ${pluginName}: migration order changed at ${JSON.stringify(expected.id)} (ledger expects ${JSON.stringify(row.migration_id)}) — inserts before applied migrations refuse startup`);
    }
    const sum = migrationChecksum(expected.sql);
    if (row.checksum !== sum) {
      throw new Error(`plugin ${pluginName}: applied migration ${JSON.stringify(row.migration_id)} checksum changed`);
    }
  }
}

// A plugin declaring the same id twice is a pack error, not a migration.
function assertUniqueMigrationIds(plugin, declared) {
  const seen = new Set();
  for (const m of declared) {
    if (seen.has(m.id)) throw new Error(`plugin ${plugin.name}: duplicate migration id ${JSON.stringify(m.id)}`);
    seen.add(m.id);
  }
}

// One migration's SQL, with the plugin name on the error so a mixed batch
// still says whose migration failed.
function runMigrationSql(db, plugin, m) {
  try {
    db.exec(m.sql);
  } catch (err) {
    throw new Error(`plugin ${plugin.name}: migration ${JSON.stringify(m.id)} failed: ${err?.message ?? err}`);
  }
}

export function runPluginMigrations({ db, plugins = [], now = Date.now, logger } = {}) {
  for (const plugin of plugins) {
    const declared = [...(plugin.migrations ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    assertUniqueMigrationIds(plugin, declared);
    const applied = db.prepare(
      "SELECT migration_id, checksum, applied_at FROM plugin_migrations WHERE plugin=? ORDER BY migration_id ASC"
    ).all(plugin.name);
    verifyApplied(plugin.name, declared, applied, plugin.manifestPath);
    const pending = declared.slice(applied.length);
    if (!pending.length) continue;
    const at = now();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const m of pending) {
        runMigrationSql(db, plugin, m);
        db.prepare(
          "INSERT INTO plugin_migrations(plugin, migration_id, checksum, applied_at) VALUES (?, ?, ?, ?)"
        ).run(plugin.name, m.id, migrationChecksum(m.sql), at);
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    logger?.info?.(`winch: applied ${pending.length} migration(s) for plugin ${plugin.name}`);
  }
}
