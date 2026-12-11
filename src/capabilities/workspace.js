// The workspace layer: one directory per task, one row per directory. The row
// is the authority on where the task's session belongs. `draining` means the
// capability was switched off while the task still runs: the session keeps its
// cwd until close.

import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";

export const meta = { name: "workspace", kinds: ["task"], layer: "workspaces" };

// Ids are opaque, so anything a filesystem could read as a separator or
// traversal is folded; ids from `newItemId` are already safe.
export function workspacePathFor(root, itemId) {
  const safe = String(itemId).replace(/[^A-Za-z0-9._-]+/g, "_") || "workspace";
  return path.join(root, safe);
}

export function createWorkspaceLayer({ core, defaultRoot }) {
  const { db, now, appendEvent, jsonIn } = core;

  function get(itemId) {
    return db.prepare("SELECT * FROM workspaces WHERE item_id=?").get(itemId) ?? null;
  }

  // Read per call, so a new root applies without a restart; `resolve` pins a
  // relative value here rather than at `mkdir` time.
  function root() {
    const row = db.prepare("SELECT config_json FROM capabilities WHERE name='workspace'").get();
    const configured = (jsonIn(row?.config_json) ?? {}).root;
    if (typeof configured !== "string" || configured.trim() === "") return defaultRoot;
    return path.resolve(configured);
  }

  function pathFor(itemId) {
    return workspacePathFor(root(), itemId);
  }

  function makeDir(dir) {
    mkdirSync(dir, { recursive: true });
  }

  function removeDir(dir) {
    rmSync(dir, { recursive: true, force: true });
  }

  // Called inside item creation and again before every wake, so it stays
  // idempotent.
  function create({ itemId, at = now() } = {}) {
    const existing = get(itemId);
    if (existing) {
      makeDir(existing.path);
      return existing;
    }
    const dir = pathFor(itemId);
    makeDir(dir);
    db.prepare(`
      INSERT INTO workspaces(item_id, path, state, created_at, updated_at)
      VALUES (?, ?, 'active', ?, ?)
    `).run(itemId, dir, at, at);
    return get(itemId);
  }

  // No state change: a draining layer stays draining until the toggle says
  // otherwise, so a wake can never resurrect a capability that is off.
  function ensure(itemId, { at = now() } = {}) {
    const row = get(itemId);
    if (!row) return create({ itemId, at });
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

// The first claim or wake after the capability is switched on creates the
// layer; an existing one is kept, draining or not.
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
