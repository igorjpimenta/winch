// The capability registry: a toggle and its settings per capability, with a
// known capability's missing row reading as on.

import { jsonIn, jsonOut } from "./core.js";
import { engineProblems, describeEngines } from "../capabilities/engines.js";
import {
  requiresMet, isSatisfied, declaredCapabilities, unmetCapabilities,
} from "../capabilities/index.js";

function plainObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} read extension must return a plain object`);
  }
  return value;
}

function capabilityDecorate(ctx, r) {
  if (!r) return null;
  return {
    ...r,
    enabled: !!r.enabled,
    config: jsonIn(r.config_json) ?? {},
    known: Boolean(ctx.capabilities[r.name]),
  };
}

function capabilityGet(ctx, name) {
  return capabilityDecorate(ctx, ctx.db.prepare("SELECT * FROM capabilities WHERE name=?").get(String(name)));
}

// A row this build cannot honor is not a toggle: off here means off in item
// lists and on every read.
function capabilityEnabled(ctx, name) {
  const capability = ctx.capabilities[name];
  if (!capability) return false;
  if (!requiresMet(ctx.db, capability)) return false;
  const row = capabilityGet(ctx, name);
  return row ? row.enabled : true;
}

function capabilityNames(ctx) {
  return ctx.db.prepare("SELECT name FROM capabilities WHERE enabled=1 ORDER BY name ASC").all()
    .map((r) => r.name)
    .filter((name) => capabilityEnabled(ctx, name));
}

function assertCapabilityToggle(ctx, name, capability, next) {
  // Dependencies are checked here, not at the call site: a half-on pair is
  // a row pointing at a directory nothing owns. Engines: same gate.
  if (!next.enabled) {
    for (const [other, module] of Object.entries(ctx.capabilities)) {
      if (other === name) continue;
      if (!(module.meta?.requires ?? []).includes(name)) continue;
      if (!capabilityEnabled(ctx, other)) continue;
      // Refuse only when a layer would actually be orphaned: an enabled
      // dependent with no rows has nothing to lose.
      const layer = module.layer;
      const bound = layer ? ctx.db.prepare(`SELECT 1 FROM ${layer} LIMIT 1`).get() : null;
      if (bound) throw new Error(`${other} requires ${name}: ${layer} still has rows`);
    }
    return;
  }
  for (const dep of capability.meta?.requires ?? []) {
    if (!capabilityEnabled(ctx, dep)) throw new Error(`${name} requires ${dep}: enable it first`);
  }
  const engines = capability.meta?.engines;
  if (engines) {
    const problems = engineProblems(engines, ctx.engineProbe !== undefined ? { probe: ctx.engineProbe } : {});
    if (problems.length) throw new Error(describeEngines(name, problems));
  }
}

function capabilitySet(ctx, name, patch = {}) {
  const { db, now, capabilities } = ctx;
  const capability = capabilities[name];
  if (!capability) throw new Error(`unknown capability: ${name}`);
  if (patch.config !== undefined) capability.validate?.(patch.config);
  const existing = capabilityGet(ctx, name);
  const t = now();
  const next = {
    enabled: patch.enabled !== undefined ? !!patch.enabled : (existing?.enabled ?? true),
    config: patch.config !== undefined ? patch.config : (existing?.config ?? {}),
  };
  assertCapabilityToggle(ctx, name, capability, next);
  upsertCapability(ctx, name, capability, next, t);
  return capabilityGet(ctx, name);
}

function upsertCapability(ctx, name, capability, next, t) {
  const { db } = ctx;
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
}

// The stored row plus the effective state: a dependent whose dependency is
// off shows off, because that is what every read and every wake will see.
// Engine state rides along: a capability whose binary vanished shows what
// enable would refuse.
function capabilityEngineState(ctx, name) {
  const spec = ctx.capabilities[name]?.meta?.engines;
  if (!spec) return [];
  const probeArg = ctx.engineProbe !== undefined ? { probe: ctx.engineProbe } : {};
  return Object.entries(spec).map(([bin, floor]) => {
    const [problem] = engineProblems({ [bin]: floor }, probeArg);
    if (!problem) return { bin, since: floor, ok: true };
    return { bin, since: floor, ok: false, reason: problem.reason, have: problem.have };
  });
}

function capabilityList(ctx) {
  return ctx.db.prepare("SELECT * FROM capabilities ORDER BY name ASC").all()
    .map((row) => ({ ...capabilityDecorate(ctx, row), enabled: capabilityEnabled(ctx, row.name), engines: capabilityEngineState(ctx, row.name) }));
}

// Null when the capability or the item is unknown; callers answer not_found.
function applyReadExtensions(ctx, name, itemId, base) {
  const data = { ...base };
  const store = ctx.getStore();
  for (const readExtension of ctx.capabilities[name].reads ?? []) {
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
  return data;
}

function capabilityRead(ctx, name, itemId) {
  const capability = ctx.capabilities[name];
  if (!capability) return null;
  const item = ctx.db.prepare("SELECT id, kind FROM items WHERE id=?").get(itemId);
  if (!item) return null;
  const applies = !capability.meta.kinds || capability.meta.kinds.includes(item.kind);
  const declared = declaredCapabilities(ctx.db, itemId).includes(String(name));
  const missing = unmetCapabilities(ctx.db, item).find((m) => m.name === String(name)) ?? null;
  const data = applies ? applyReadExtensions(ctx, name, itemId, capability.read(itemId) ?? {}) : {};
  return {
    name: String(name),
    itemId,
    declared,
    applies,
    enabled: applies ? capabilityEnabled(ctx, name) : false,
    satisfied: applies && isSatisfied(ctx.db, String(name), itemId),
    ...(missing ? { unmet: missing.reason } : {}),
    data,
  };
}

// The declaration rows are written by the item store, inside the same
// transaction as the item; this is the read side the assign gate uses.
function capabilityUnmet(ctx, itemId) {
  const item = ctx.db.prepare("SELECT id, kind FROM items WHERE id=?").get(itemId);
  return unmetCapabilities(ctx.db, item ?? null);
}

function capabilityProvision(ctx, name, itemId) {
  const capability = ctx.capabilities[name];
  if (!capability) throw new Error(`unknown capability: ${name}`);
  if (!capability.provision) throw new Error(`${name} has no provision step`);
  const item = ctx.db.prepare("SELECT kind FROM items WHERE id=?").get(itemId);
  if (!item) throw new Error(`item not found: ${itemId}`);
  if (capability.meta.kinds && !capability.meta.kinds.includes(item.kind)) {
    throw new Error(`${name} does not apply to a ${item.kind}`);
  }
  if (!capabilityEnabled(ctx, name)) throw new Error(`${name} is off`);
  return capability.provision(itemId);
}

export function createCapabilityApi({ core, capabilities = {}, getStore = () => null, engineProbe = undefined }) {
  const ctx = { db: core.db, now: core.now, capabilities, getStore, engineProbe };
  return {
    get: (name) => capabilityGet(ctx, name),
    enabled: (name) => capabilityEnabled(ctx, name),
    names: () => capabilityNames(ctx),
    set: (name, patch = {}) => capabilitySet(ctx, name, patch),
    list: () => capabilityList(ctx),
    read: (name, itemId) => capabilityRead(ctx, name, itemId),
    unmet: (itemId) => capabilityUnmet(ctx, itemId),
    provision: (name, itemId) => capabilityProvision(ctx, name, itemId),
    modules: capabilities,
  };
}
