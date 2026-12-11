// The capability registry: a toggle and its settings per capability, with a
// known capability's missing row reading as on.

import { jsonIn, jsonOut } from "./core.js";

export function createCapabilityApi({ core, capabilities = {} }) {
  const { db, now } = core;

  function decorate(r) {
    if (!r) return null;
    return {
      ...r,
      enabled: !!r.enabled,
      config: jsonIn(r.config_json) ?? {},
      known: Boolean(capabilities[r.name]),
    };
  }

  function get(name) {
    return decorate(db.prepare("SELECT * FROM capabilities WHERE name=?").get(String(name)));
  }

  // A row this build cannot honor is not a toggle: off here means off in item
  // lists and on every read.
  function enabled(name) {
    if (!capabilities[name]) return false;
    const row = get(name);
    return row ? row.enabled : true;
  }

  function names() {
    return db.prepare("SELECT name FROM capabilities WHERE enabled=1 ORDER BY name ASC").all()
      .map((r) => r.name)
      .filter((name) => Boolean(capabilities[name]));
  }

  function set(name, patch = {}) {
    const capability = capabilities[name];
    if (!capability) throw new Error(`unknown capability: ${name}`);
    if (patch.config !== undefined) capability.validate?.(patch.config);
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
      // `set` never creates a row: enabling only revives what was running.
      if (next.enabled) capability.promote({ at: t });
      else capability.drain({ at: t });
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

  // Null when the capability or the item is unknown; callers answer not_found.
  function read(name, itemId) {
    const capability = capabilities[name];
    if (!capability) return null;
    const item = db.prepare("SELECT kind FROM items WHERE id=?").get(itemId);
    if (!item) return null;
    const applies = !capability.meta.kinds || capability.meta.kinds.includes(item.kind);
    return {
      name: String(name),
      itemId,
      enabled: applies ? enabled(name) : false,
      data: applies ? (capability.read(itemId) ?? {}) : {},
    };
  }

  function provision(name, itemId) {
    const capability = capabilities[name];
    if (!capability) throw new Error(`unknown capability: ${name}`);
    if (!capability.provision) throw new Error(`${name} has no provision step`);
    const item = db.prepare("SELECT kind FROM items WHERE id=?").get(itemId);
    if (!item) throw new Error(`item not found: ${itemId}`);
    if (capability.meta.kinds && !capability.meta.kinds.includes(item.kind)) {
      throw new Error(`${name} does not apply to a ${item.kind}`);
    }
    if (!enabled(name)) throw new Error(`${name} is off`);
    return capability.provision(itemId);
  }

  return { get, enabled, names, set, list, read, provision };
}
