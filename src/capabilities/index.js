import * as workspace from "./workspace/index.js";
import * as repo from "./repo/index.js";

export const CAPABILITIES = { workspace, repo };

// `liveStates` is the rows a capability still wants announced; the default is
// the workspace vocabulary so a module that predates the field keeps working.
const DEFAULT_LIVE_STATES = ["active", "draining"];
const DEFAULT_SATISFIED_STATES = DEFAULT_LIVE_STATES;

export function createCapabilityRegistry({ core, defaultWorkspaceRoot, defaultRepoRoot }) {
  const workspaces = workspace.createWorkspaceLayer({ core, defaultRoot: defaultWorkspaceRoot });
  const repos = repo.createRepoLayer({ core, workspace: workspaces, defaultRepoRoot });
  return {
    workspace: { ...workspaces, meta: workspace.meta },
    repo: { ...repos, meta: repo.meta },
  };
}

function enabledIn(db, name) {
  const capability = CAPABILITIES[name];
  if (!capability) return false;
  const row = db.prepare("SELECT enabled FROM capabilities WHERE name=?").get(name);
  return row ? !!row.enabled : true;
}

// A dependency that is off makes the dependent off, not half-on: there is no
// directory to own a checkout in, and nothing would sweep it.
export function requiresMet(db, capability) {
  const requires = capability.meta?.requires ?? [];
  return requires.every((name) => enabledIn(db, name));
}

// How a layer row is found from an item. A workspace is keyed by the item
// itself; a checkout is keyed to the workspace that holds its directory, so the
// lookup goes through it. Layers default to the item's own key.
function layerPredicate(capability) {
  const key = capability.meta.itemKey ?? { column: "item_id" };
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
    if (names.includes(name) || !capability.meta.layer) continue;
    if (!requiresMet(db, capability)) continue;
    const states = capability.meta.liveStates ?? DEFAULT_LIVE_STATES;
    const placeholders = states.map(() => "?").join(",");
    const live = db.prepare(
      `SELECT 1 FROM ${capability.meta.layer} WHERE ${layerPredicate(capability)} AND state IN (${placeholders})`,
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
// announced", which is not the same promise: a failed checkout is announced
// and still has no worktree.
export function isSatisfied(db, name, itemId) {
  const capability = CAPABILITIES[name];
  if (!capability?.meta.layer) return false;
  const states = capability.meta.satisfiedStates ?? capability.meta.liveStates ?? DEFAULT_SATISFIED_STATES;
  const placeholders = states.map(() => "?").join(",");
  return Boolean(db.prepare(
    `SELECT 1 FROM ${capability.meta.layer} WHERE ${layerPredicate(capability)} AND state IN (${placeholders})`,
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

// Closing an item is the only deletion path, and it belongs to the capability
// that owns the resource: the sweep knows the interface, not the tables.
export function cleanupClosedLayers(store, { limit = 50 } = {}) {
  const removed = [];
  // Dependents first: a worktree must be unregistered from the shared clone
  // before the directory that holds it disappears.
  const ordered = Object.keys(CAPABILITIES).sort(
    (a, b) => (CAPABILITIES[b].meta?.requires?.length ?? 0) - (CAPABILITIES[a].meta?.requires?.length ?? 0),
  );
  for (const name of ordered) {
    const layer = store[name];
    if (!layer?.closedActive || !layer?.drop) continue;
    for (const row of layer.closedActive(limit)) {
      if (layer.drop(row.id)) removed.push({ capability: name, itemId: row.id });
    }
  }
  return removed;
}
