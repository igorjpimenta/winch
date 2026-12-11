// Capability state: what this deployment has turned on. The table holds a
// toggle and its settings; the vocabulary and the behaviour are code (see
// `src/capabilities/`). A missing row is "not toggled" and reads as on.

import { jsonIn, jsonOut } from "./core.js";

export function createCapabilityApi({ core, capabilities = {} }) {
  const { db, now } = core;

  function decorate(r) {
    if (!r) return null;
    return { ...r, enabled: !!r.enabled, config: jsonIn(r.config_json) ?? {} };
  }

  function get(name) {
    return decorate(db.prepare("SELECT * FROM capabilities WHERE name=?").get(String(name)));
  }

  /** A capability is on unless a row says otherwise. */
  function enabled(name) {
    const row = get(name);
    return row ? row.enabled : true;
  }

  function names() {
    return db.prepare("SELECT name FROM capabilities WHERE enabled=1 ORDER BY name ASC").all().map((r) => r.name);
  }

  function set(name, patch = {}) {
    const existing = get(name);
    const t = now();
    const next = {
      enabled: patch.enabled !== undefined ? !!patch.enabled : (existing?.enabled ?? true),
      config: patch.config !== undefined ? patch.config : (existing?.config ?? {}),
    };
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`
        INSERT INTO capabilities(name, enabled, config_json, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          enabled=excluded.enabled, config_json=excluded.config_json,
          updated_at=excluded.updated_at
      `).run(name, next.enabled ? 1 : 0, jsonOut(next.config), t);
      // Same transaction as the toggle. `set` never creates a row: enabling
      // only revives what was already running.
      const capability = capabilities[name];
      if (capability) {
        if (next.enabled) capability.promote({ at: t });
        else capability.drain({ at: t });
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return get(name);
  }

  function list() {
    return db.prepare("SELECT * FROM capabilities ORDER BY name ASC").all().map(decorate);
  }

  /** Read-only: no row is created here, so a poll never provisions. */
  function read(name, itemId) {
    const layer = capabilities[name]?.read(itemId) ?? null;
    return {
      name: String(name),
      itemId,
      enabled: enabled(name),
      state: layer?.state ?? null,
      path: layer?.path ?? null,
    };
  }

  return { get, enabled, names, set, list, read };
}
