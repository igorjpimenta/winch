// The workspace capability: one directory per task, one row per directory.
//
// The row is the authority on where a task's session belongs; the wake payload
// names the capability and the receiver reads the path from here. `draining`
// marks a layer whose capability was switched off while the task still runs:
// the session keeps its cwd until close and no new row is created meanwhile.

import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";

// What the registry needs without instantiating the layer.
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

  // Read per call, so a new root takes effect without a restart. `resolve`
  // makes a relative value absolute here, not at `mkdir` time.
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

  // Idempotent: item creation calls this inside its transaction, and every
  // wake calls it again before the payload leaves.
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

  function drain({ at = now() } = {}) {
    return db.prepare("UPDATE workspaces SET state='draining', updated_at=? WHERE state='active'").run(at).changes;
  }

  function promote({ at = now() } = {}) {
    return db.prepare("UPDATE workspaces SET state='active', updated_at=? WHERE state='draining'").run(at).changes;
  }

  // A crash between these two leaves a row without its directory, which
  // `ensure` rebuilds; directory gone and row gone is the finished state.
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
    drain,
    promote,
    drop,
    removeDir,
    closedActive,
    read,
  };
}

// A wake for a task gets its directory when the capability is on; a task whose
// layer predates the switch keeps the one it has. Off with no layer means
// nothing to create, and the wake names no workspace.
export function ensureWorkspace(store, itemId) {
  const item = store.item.get(itemId, { includeDeleted: true });
  if (!item || item.kind !== "task") return null;
  if (!store.capability.enabled("workspace")) return null;
  return store.workspace.ensure(itemId);
}

// Off the dispatch tick, so cleanup never blocks a status transition.
export function cleanupClosedWorkspaces(store, { limit = 50 } = {}) {
  const removed = [];
  for (const row of store.workspace.closedActive(limit)) {
    if (store.workspace.drop(row.id)) removed.push(row.id);
  }
  return removed;
}
