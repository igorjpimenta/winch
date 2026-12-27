import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseJsonStrict } from "../plugins/manifest.js";
import { validateEnginesSpec } from "./engines.js";
import * as workspace from "./workspace/index.js";
import * as repo from "./repo/index.js";


const FACT_KEYS = new Set([
  "kinds", "requires", "engines", "lazy", "summary", "satisfiedBy",
]);

// The declarative facts of a capability live in capability.json beside its
// module; index.js contributes behavior (verbs, actions, the layer). The
// folder name is the capability name, so a manifest states no name of its
// own — a stray "name" key refuses as unknown. A typo must refuse at load,
// not surface as a half-working capability.
function assertFactTypes(facts, name) {
  if (!Array.isArray(facts.kinds)) throw new Error(`winch: capability.json (${name}) kinds must be a list of item kinds`);
  if (facts.kinds.some((kind) => typeof kind !== "string" || kind.trim() === "")) {
    throw new Error(`winch: capability.json (${name}) kinds must contain non-empty strings`);
  }
  if (facts.requires !== undefined) {
    if (!Array.isArray(facts.requires)) throw new Error(`winch: capability.json (${name}) requires must be a list`);
    if (facts.requires.some((dep) => typeof dep !== "string" || dep.trim() === "")) {
      throw new Error(`winch: capability.json (${name}) requires must contain non-empty strings`);
    }
  }
}

function assertOptionalFactTypes(facts, name) {
  if (facts.lazy !== undefined && typeof facts.lazy !== "boolean") throw new Error(`winch: capability.json (${name}) lazy must be a boolean`);
  for (const key of ["summary", "satisfiedBy"]) {
    if (facts[key] !== undefined && (typeof facts[key] !== "string" || facts[key].trim() === "")) {
      throw new Error(`winch: capability.json (${name}) ${key} must be a non-empty string`);
    }
  }
  validateEnginesSpec(facts.engines, name);
}

export function loadCapabilityFacts(dir, name) {
  const facts = parseJsonStrict(readFileSync(path.join(fileURLToPath(dir), "capability.json"), "utf8"), `capability.json (${name})`);
  for (const key of Object.keys(facts)) {
    if (!FACT_KEYS.has(key)) throw new Error(`winch: capability.json (${name}) has an unknown field ${JSON.stringify(key)} (known: ${[...FACT_KEYS].join(", ")})`);
  }
  assertFactTypes(facts, name);
  assertOptionalFactTypes(facts, name);
  return facts;
}

// One meta object: the manifest's facts plus the module's schema facts —
// verbs, the layer table, the state vocabulary and which states count as
// satisfied are all the layer module's exports.
function capabilityMeta(dir, name, module) {
  const facts = loadCapabilityFacts(dir, name);
  const liveStates = [...module.states];
  return {
    ...facts,
    liveStates,
    satisfiedStates: [...module.satisfied],
    verbs: { ...(module.verbs ?? {}) },
  };
}

// The merged declaration, built once at load: consumers outside the registry
// (loader verb checks, the CLI view) read the same facts.
export const CAPABILITIES = Object.freeze({
  workspace: Object.freeze({ ...workspace, meta: capabilityMeta(new URL("./workspace/", import.meta.url), "workspace", workspace) }),
  repo: Object.freeze({ ...repo, meta: capabilityMeta(new URL("./repo/", import.meta.url), "repo", repo) }),
});

// The registry hands mutable meta to plugins (extensions add verbs), so each
// registry clones the shared declaration.
function cloneMeta(meta) {
  return {
    ...meta,
    kinds: [...meta.kinds],
    requires: meta.requires ? [...meta.requires] : meta.requires,
    engines: meta.engines ? { ...meta.engines } : meta.engines,
    liveStates: [...meta.liveStates],
    satisfiedStates: meta.satisfiedStates ? [...meta.satisfiedStates] : meta.satisfiedStates,
    verbs: { ...meta.verbs },
  };
}

// The registry hands mutable meta to plugins (extensions add verbs), so each
// registry clones the shared declaration and layers the runtime objects.
function buildRuntime({ workspaces, repos }) {
  const runtime = {
    workspace: {
      ...workspaces,
      layer: CAPABILITIES.workspace.layer,
      itemKey: CAPABILITIES.workspace.itemKey,
      meta: cloneMeta(CAPABILITIES.workspace.meta),
      actions: { ...workspace.actions },
      reads: [],
    },
    repo: {
      ...repos,
      layer: CAPABILITIES.repo.layer,
      itemKey: CAPABILITIES.repo.itemKey,
      meta: cloneMeta(CAPABILITIES.repo.meta),
      actions: { ...repo.actions },
      reads: [],
    },
  };
  return runtime;
}

// Plugin extensions attach to the runtime copy, never the frozen declaration:
// verbs land in meta, actions and reads on the layer.
function applyPluginExtensions({ runtime, plugins }) {
  const extensions = plugins?.extensions instanceof Map ? plugins.extensions : new Map();
  for (const [name, extension] of extensions) {
    const target = runtime[name];
    if (!target) throw new Error(`winch: plugin extension targets unknown capability ${JSON.stringify(name)}`);
    for (const [verb, meta] of Object.entries(extension.verbs ?? {})) {
      if (Object.prototype.hasOwnProperty.call(target.meta.verbs, verb)) {
        throw new Error(`winch: plugin extension duplicates capability verb ${name}.${verb}`);
      }
      target.meta.verbs[verb] = meta;
    }
    for (const [verb, handler] of Object.entries(extension.actions ?? {})) {
      if (target.actions[verb] !== undefined) {
        throw new Error(`winch: plugin extension duplicates capability action ${name}.${verb}`);
      }
      target.actions[verb] = handler;
    }
    for (const read of extension.reads ?? []) target.reads.push(read);
  }
}

export function createCapabilityRegistry({ core, defaultWorkspaceRoot, defaultRepoRoot, plugins = null }) {
  const workspaces = workspace.createWorkspaceLayer({ core, defaultRoot: defaultWorkspaceRoot });
  const repos = repo.createRepoLayer({ core, workspace: workspaces, defaultRepoRoot });
  const runtime = buildRuntime({ workspaces, repos });
  applyPluginExtensions({ runtime, plugins });
  return runtime;
}

function enabledIn(db, name) {
  const capability = CAPABILITIES[name];
  if (!capability) return false;
  const row = db.prepare("SELECT enabled FROM capabilities WHERE name=?").get(name);
  return row ? !!row.enabled : true;
}

// A dependency that is off makes the dependent off, not half-on: a layer whose
// resource lives inside another's has nothing to hold it.
export function requiresMet(db, capability) {
  const requires = capability.meta?.requires ?? [];
  return requires.every((name) => enabledIn(db, name));
}

// How a layer row is found from an item: a column on the layer, or a join
// through the table that owns the row. Layers default to the item's own key.
function layerPredicate(capability) {
  const key = capability.itemKey ?? { column: "item_id" };
  return key.via
    ? `${key.column} IN (SELECT id FROM ${key.via} WHERE item_id = ?)`
    : `${key.column} = ?`;
}

// Draining stays listed so a resumed session keeps what it already has.
export function capabilityNamesFor(db, item) {
  const names = db.prepare("SELECT name FROM capabilities WHERE enabled=1 ORDER BY name ASC").all()
    .map((row) => row.name)
    .filter((name) => {
      const capability = CAPABILITIES[name];
      if (!capability) return false;
      const kinds = capability.meta.kinds;
      if (kinds && !kinds.includes(item.kind)) return false;
      // A lazy layer is created by its own verb, not with the item, so the
      // name means nothing until a row exists.
      if (capability.meta.lazy) return false;
      return requiresMet(db, capability);
    });
  for (const [name, capability] of Object.entries(CAPABILITIES)) {
    if (names.includes(name) || !capability.layer) continue;
    if (!requiresMet(db, capability)) continue;
    const states = capability.meta.liveStates;
    const placeholders = states.map(() => "?").join(",");
    const live = db.prepare(
      `SELECT 1 FROM ${capability.layer} WHERE ${layerPredicate(capability)} AND state IN (${placeholders})`,
    ).get(item.id, ...states);
    if (live) names.push(name);
  }
  return names.sort();
}

// What the record says it needs. Declaring is not allocating: no row here is
// a directory, a clone or a worktree.
export function declaredCapabilities(db, itemId) {
  return db.prepare("SELECT name FROM item_capabilities WHERE item_id=? ORDER BY name ASC")
    .all(itemId).map((r) => r.name);
}

// A row in a state the capability calls satisfied. `liveStates` means "still
// announced", a weaker promise: a row can be announced and unusable.
export function isSatisfied(db, name, itemId) {
  const capability = CAPABILITIES[name];
  if (!capability?.layer) return false;
  const states = capability.meta.satisfiedStates;
  const placeholders = states.map(() => "?").join(",");
  return Boolean(db.prepare(
    `SELECT 1 FROM ${capability.layer} WHERE ${layerPredicate(capability)} AND state IN (${placeholders})`,
  ).get(itemId, ...states));
}

// A declaration is met only when the capability applies, is on, its own
// requirements are on, and its layer holds a live row for the item. The reason
// matters: "off" is an operator toggle, "unbound" is a missing verb. A
// declaration on a kind the capability cannot serve is a default for the
// children that can, not an unmet requirement.
export function unmetCapabilities(db, item) {
  if (!item) return [];
  const out = [];
  for (const name of declaredCapabilities(db, item.id)) {
    const capability = CAPABILITIES[name];
    if (!capability) { out.push({ name, reason: "unknown" }); continue; }
    const kinds = capability.meta.kinds;
    if (kinds && !kinds.includes(item.kind)) continue;
    if (!enabledIn(db, name)) { out.push({ name, reason: "off" }); continue; }
    if (!requiresMet(db, capability)) { out.push({ name, reason: "requires" }); continue; }
    if (isSatisfied(db, name, item.id)) continue;
    out.push({ name, reason: "unbound" });
  }
  return out;
}

// Called before anything is written: a typo in a declaration must fail the
// plan, not leave a task that can never be assigned.
export function validateDeclarations(kind, names) {
  const out = [];
  for (const raw of names ?? []) {
    const name = String(raw).trim();
    if (!name) continue;
    const capability = CAPABILITIES[name];
    if (!capability) throw new Error(`unknown capability: ${name}`);
    const kinds = capability.meta.kinds;
    if (kinds && !kinds.includes(kind)) throw new Error(`${name} does not apply to a ${kind}`);
    out.push(name);
  }
  return [...new Set(out)];
}

export function describeUnmet(missing) {
  return missing.map(({ name, reason }) => {
    const meta = CAPABILITIES[name]?.meta;
    if (reason === "off") return `${name} is off (winch capability set ${name} on)`;
    if (reason === "requires") return `${name} requires ${(meta?.requires ?? []).join(", ")}, which is off`;
    if (reason === "unknown") return `${name} is not a capability this build knows`;
    return `${name} is declared but not set up: ${meta?.satisfiedBy ?? "no provisioning step"}`;
  }).join("; ");
}

const mostDependentFirst = (a, b) =>
  (CAPABILITIES[b].meta?.requires?.length ?? 0) - (CAPABILITIES[a].meta?.requires?.length ?? 0);

// Closing an item is the only deletion path, and it belongs to the capability
// that owns the resource: the sweep knows the interface, not the tables.
export function cleanupClosedLayers(store, { limit = 50 } = {}) {
  const removed = [];
  const ordered = Object.keys(CAPABILITIES).sort(mostDependentFirst);
  for (const name of ordered) {
    const layer = store[name];
    if (!layer?.closedActive || !layer?.drop) continue;
    for (const row of layer.closedActive(limit)) {
      if (layer.drop(row.id)) removed.push({ capability: name, itemId: row.id });
    }
  }
  return removed;
}
