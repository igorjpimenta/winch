// The capability registry: a toggle and its settings per capability, with a
// known capability's missing row reading as on.

import { jsonIn, jsonOut } from "./core.js";
import { hostProblems, describeHost } from "../capabilities/host.js";
import {
  requiresMet, isSatisfied, declaredCapabilities, unmetCapabilities,
} from "../capabilities/index.js";

function plainObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} read extension must return a plain object`);
  }
  return value;
}

export function createCapabilityApi({ core, capabilities = {}, getStore = () => null, hostProbe = undefined }) {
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
    const capability = capabilities[name];
    if (!capability) return false;
    if (!requiresMet(db, capability)) return false;
    const row = get(name);
    return row ? row.enabled : true;
  }

  function names() {
    return db.prepare("SELECT name FROM capabilities WHERE enabled=1 ORDER BY name ASC").all()
      .map((r) => r.name)
      .filter((name) => enabled(name));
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
    // Dependencies are checked here, not at the call site: a half-on pair is a
    // row pointing at a directory nothing owns. Host binaries get the same
    // treatment: an enable without git on PATH would only fail later, mid-verb.
    if (next.enabled) {
      for (const dep of capability.meta?.requires ?? []) {
        if (!enabled(dep)) throw new Error(`${name} requires ${dep}: enable it first`);
      }
      const host = capability.meta?.host;
      if (host?.length) {
        const problems = hostProblems(host, hostProbe !== undefined ? { probe: hostProbe } : {});
        if (problems.length) throw new Error(describeHost(name, problems));
      }
    } else {
      for (const [other, module] of Object.entries(capabilities)) {
        if (other === name) continue;
        if (!(module.meta?.requires ?? []).includes(name)) continue;
        if (!enabled(other)) continue;
        // Refuse only when a layer would actually be orphaned: an enabled
        // dependent with no rows has nothing to lose.
        const layer = module.meta?.layer;
        const bound = layer ? db.prepare(`SELECT 1 FROM ${layer} LIMIT 1`).get() : null;
        if (bound) throw new Error(`${other} requires ${name}: ${layer} still has rows`);
      }
    }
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

  // The stored row plus the effective state: a dependent whose dependency is
  // off shows off, because that is what every read and every wake will see.
  // Host state rides along: a capability enabled before its binary vanished
  // (or with no row at all, which reads as on) shows what enable would refuse.
  function hostState(name) {
    const spec = capabilities[name]?.meta?.host;
    if (!spec?.length) return [];
    const probeArg = hostProbe !== undefined ? { probe: hostProbe } : {};
    return spec.map(({ bin, since }) => {
      const [problem] = hostProblems([{ bin, since }], probeArg);
      if (!problem) return { bin, since: since ?? null, ok: true };
      return { bin, since: since ?? null, ok: false, reason: problem.reason, have: problem.have };
    });
  }

  function list() {
    return db.prepare("SELECT * FROM capabilities ORDER BY name ASC").all()
      .map((row) => ({ ...decorate(row), enabled: enabled(row.name), host: hostState(row.name) }));
  }

  // Null when the capability or the item is unknown; callers answer not_found.
  function read(name, itemId) {
    const capability = capabilities[name];
    if (!capability) return null;
    const item = db.prepare("SELECT id, kind FROM items WHERE id=?").get(itemId);
    if (!item) return null;
    const applies = !capability.meta.kinds || capability.meta.kinds.includes(item.kind);
    const declared = declaredCapabilities(db, itemId).includes(String(name));
    const missing = unmetCapabilities(db, item).find((m) => m.name === String(name)) ?? null;
    let data = {};
    if (applies) {
      const base = capability.read(itemId) ?? {};
      data = { ...base };
      const store = getStore();
      for (const readExtension of capability.reads ?? []) {
        const extension = plainObject(
          readExtension({ store, itemId, base }),
          `${String(name)} capability`,
        );
        for (const [key, value] of Object.entries(extension)) {
          if (Object.prototype.hasOwnProperty.call(data, key)) {
            throw new Error(`${String(name)} capability read extension returned duplicate key ${JSON.stringify(key)}`);
          }
          data[key] = value;
        }
      }
    }
    return {
      name: String(name),
      itemId,
      declared,
      applies,
      enabled: applies ? enabled(name) : false,
      satisfied: applies && isSatisfied(db, String(name), itemId),
      ...(missing ? { unmet: missing.reason } : {}),
      data,
    };
  }

  // The declaration rows are written by the item store, inside the same
  // transaction as the item; this is the read side the assign gate uses.
  function unmet(itemId) {
    const item = db.prepare("SELECT id, kind FROM items WHERE id=?").get(itemId);
    return unmetCapabilities(db, item ?? null);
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

  return { get, enabled, names, set, list, read, unmet, provision, modules: capabilities };
}
