// The workspace capability: one directory per task, one row per directory.
//
// The row is the authority on where a task runs — the wake payload names the
// capability and the receiver reads the path from here. The row exists only
// while the capability is enabled: it is created with the task, or lazily on
// the first wake after the capability is switched on, and deleted together
// with the directory when the task closes. `draining` marks a layer whose
// capability was switched off while the task still runs; the session keeps its
// cwd until close and no new row is created meanwhile.
//
// The path is a pure function of the item id and the root, so a
// closed-and-reopened task gets the same directory back without a tombstone
// row. The root is deployment state and lives in the capability's `config_json`
// (`{ "root": "/srv/winch/workspaces" }`) beside the toggle: the server that
// owns the database decides where layers go, and a receiver is never told.
// Only a layer that does not exist yet consults it — a row's `path` is fixed
// once written, so re-pointing the root never relocates a live workspace.

import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

// What the registry needs to know without instantiating the layer: the item
// kinds it applies to and the table that holds it.
export const meta = { name: "workspace", kinds: ["task"], layer: "workspaces" };

// Item ids are opaque, so the directory name cannot assume a shape. Anything
// a filesystem could read as a separator or traversal is folded to `_`; ids
// from `newItemId` are already safe, so the fold only affects caller ids.
export function workspacePathFor(root, itemId) {
  const safe = String(itemId).replace(/[^A-Za-z0-9._-]+/g, "_") || "workspace";
  return path.join(root, safe);
}

export function createWorkspaceLayer({ core, defaultRoot }) {
  const { db, now, appendEvent, jsonIn } = core;

  function get(itemId) {
    return db.prepare("SELECT * FROM workspaces WHERE item_id=?").get(itemId) ?? null;
  }

  // Config over default, read per call: `set()` writes the row and the next
  // layer picks the new root up without a restart. An empty or missing value
  // leaves the default in place; a relative one resolves against the process
  // cwd so the directory does not depend on where the path was written.
  function root() {
    const row = db.prepare("SELECT config_json FROM capabilities WHERE name='workspace'").get();
    const configured = (jsonIn(row?.config_json) ?? {}).root;
    if (typeof configured !== "string" || configured.trim() === "") return defaultRoot;
    return path.resolve(configured);
  }

  function pathFor(itemId, { root: base = root() } = {}) {
    return workspacePathFor(base, itemId);
  }

  function makeDir(dir) {
    mkdirSync(dir, { recursive: true });
  }

  function removeDir(dir) {
    rmSync(dir, { recursive: true, force: true });
  }

  // Idempotent: the item create path calls this inside its transaction, and
  // the wake path calls `ensure` again before every payload.
  function create({ itemId, at = now(), root: base = root() } = {}) {
    const existing = get(itemId);
    if (existing) {
      makeDir(existing.path);
      return existing;
    }
    const dir = pathFor(itemId, { root: base });
    makeDir(dir);
    db.prepare(`
      INSERT INTO workspaces(item_id, path, state, created_at, updated_at)
      VALUES (?, ?, 'active', ?, ?)
    `).run(itemId, dir, at, at);
    return get(itemId);
  }

  // No state change: a draining layer stays draining until the toggle says
  // otherwise, so a wake can never resurrect a capability that is off.
  function ensure(itemId, { at = now(), root: base = root() } = {}) {
    const row = get(itemId);
    if (!row) return create({ itemId, at, root: base });
    makeDir(row.path);
    return row;
  }

  // The state a wake and a capability read care about: `active`, `draining`
  // or null when the task has no layer at all.
  function liveFor(itemId) {
    const row = get(itemId);
    return row && (row.state === "active" || row.state === "draining") ? row.state : null;
  }

  function markDraining({ at = now() } = {}) {
    return db.prepare("UPDATE workspaces SET state='draining', updated_at=? WHERE state='active'").run(at).changes;
  }

  function promoteDraining({ at = now() } = {}) {
    return db.prepare("UPDATE workspaces SET state='active', updated_at=? WHERE state='draining'").run(at).changes;
  }

  // Directory and row go together. A crash between them leaves a row whose
  // directory is missing, which `ensure` recreates on the next wake; the
  // reverse (directory gone, row gone) is the finished state.
  function drop(itemId, { at = now(), actor = "system" } = {}) {
    const row = get(itemId);
    if (!row) return null;
    removeDir(row.path);
    db.prepare("DELETE FROM workspaces WHERE item_id=?").run(itemId);
    const item = db.prepare("SELECT status FROM item_state WHERE item_id=?").get(itemId);
    if (item) {
      appendEvent({
        itemId,
        fromStatus: item.status,
        toStatus: item.status,
        kind: "workspace.removed",
        actor,
        note: row.path,
        at,
      });
    }
    return row;
  }

  function closedActive(limit = 50) {
    return db.prepare(`
      SELECT w.item_id AS id, w.path
        FROM workspaces w
        JOIN item_state s ON s.item_id = w.item_id
       WHERE s.status IN ('done','cancelled')
         AND w.state IN ('active','draining')
       ORDER BY s.closed_at ASC
       LIMIT ?
    `).all(limit);
  }

  // The capability-level contract the registry calls: drain/promote for the
  // toggle, read for the item contract.
  function read(itemId) {
    const row = get(itemId);
    return { state: row?.state ?? null, path: row?.path ?? null };
  }

  return {
    root,
    get,
    pathFor,
    create,
    ensure,
    liveFor,
    markDraining,
    promoteDraining,
    drop,
    removeDir,
    closedActive,
    read,
    drain: markDraining,
    promote: promoteDraining,
    exists: (itemId) => {
      const row = get(itemId);
      return Boolean(row && row.state === "active" && existsSync(row.path));
    },
  };
}

// A wake for a task gets its directory when the capability is on; a task whose
// layer predates the toggle switch keeps the one it has. When the capability is
// off and no layer exists, there is nothing to create and the wake carries no
// workspace capability.
export function ensureWorkspace(store, itemId) {
  const item = store.item.get(itemId, { includeDeleted: true });
  if (!item || item.kind !== "task") return null;
  if (!store.capability.enabled("workspace")) return null;
  return store.workspace.ensure(itemId);
}

// Called from the dispatch pump: a closed task's layer is removed on the next
// tick rather than in the status write, so cleanup never blocks a transition.
export function cleanupClosedWorkspaces(store, { limit = 50 } = {}) {
  const removed = [];
  for (const row of store.workspace.closedActive(limit)) {
    if (store.workspace.drop(row.id)) removed.push(row.id);
  }
  return removed;
}
