import * as workspace from "./workspace/index.js";
import * as repo from "./repo/index.js";

export const CAPABILITIES = { workspace, repo };

// `liveStates` is the rows a capability still wants announced; the default is
// the workspace vocabulary so a module that predates the field keeps working.
const DEFAULT_LIVE_STATES = ["active", "draining"];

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
      `SELECT 1 FROM ${capability.meta.layer} WHERE item_id=? AND state IN (${placeholders})`,
    ).get(item.id, ...states);
    if (live) names.push(name);
  }
  return names.sort();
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
