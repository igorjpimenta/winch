import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { newWorkspaceId } from "../../ids.js";

export const meta = {
  name: "workspace",
  kinds: ["task"],
  layer: "workspaces",
  itemKey: { column: "item_id" },
  liveStates: ["active", "draining"],
  summary: "a directory of its own, created with the task and kept until it closes",
  satisfiedBy: "created with the task; nothing to run",
};

const CONFIG_KEYS = ["root", "retentionMs"];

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

  function config() {
    const row = db.prepare("SELECT config_json FROM capabilities WHERE name='workspace'").get();
    return jsonIn(row?.config_json) ?? {};
  }

  // Called before the row is written, so a bad root never reaches a layer.
  function validate(next) {
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      throw new Error("workspace: config must be an object");
    }
    for (const key of Object.keys(next)) {
      if (!CONFIG_KEYS.includes(key)) throw new Error(`workspace: unknown config key: ${key}`);
    }
    if (next.root !== undefined) {
      if (typeof next.root !== "string" || next.root.trim() === "") {
        throw new Error("workspace: config.root must be a non-empty string");
      }
      if (!path.isAbsolute(next.root)) throw new Error(`workspace: config.root must be absolute: ${next.root}`);
    }
    if (next.retentionMs !== undefined && (!Number.isInteger(next.retentionMs) || next.retentionMs < 0)) {
      throw new Error("workspace: config.retentionMs must be a non-negative integer");
    }
  }

  // Read per call so a new root applies without a restart.
  function root() {
    const configured = config().root;
    if (typeof configured !== "string" || configured.trim() === "") return defaultRoot;
    return path.resolve(configured);
  }

  function retentionMs() {
    const value = config().retentionMs;
    return Number.isInteger(value) && value > 0 ? value : 0;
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

  // Item creation and every wake call this: it must stay idempotent.
  function create({ itemId, at = now() } = {}) {
    const existing = get(itemId);
    if (existing) {
      makeDir(existing.path);
      return existing;
    }
    const dir = pathFor(itemId);
    makeDir(dir);
    db.prepare(`
      INSERT INTO workspaces(id, item_id, path, state, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, ?)
    `).run(newWorkspaceId(), itemId, dir, at, at);
    return get(itemId);
  }

  // No state change here, so a wake cannot resurrect a draining layer.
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

  // A crash between row and directory leaves a row that `ensure` repairs.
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

  // `closed_at` is the clock: a retention window leaves the directory alone
  // until the item has been closed at least that long.
  function closedActive(limit = 50) {
    return db.prepare(`
      SELECT w.item_id AS id, w.path
        FROM workspaces w
        JOIN item_state s ON s.item_id = w.item_id
       WHERE s.status IN ('done','cancelled')
         AND w.state IN ('active','draining')
         AND s.closed_at <= ?
       ORDER BY s.closed_at ASC
       LIMIT ?
    `).all(now() - retentionMs(), limit);
  }

  function read(itemId) {
    const row = get(itemId);
    if (!row) return { state: null, path: null, since: null, exists: false };
    return { state: row.state, path: row.path, since: row.updated_at, exists: existsSync(row.path) };
  }

  return {
    root,
    get,
    pathFor,
    create,
    ensure,
    provision: (itemId) => ensure(itemId),
    drain,
    promote,
    drop,
    removeDir,
    closedActive,
    read,
    validate,
  };
}

export function ensureWorkspace(store, itemId) {
  const item = store.item.get(itemId, { includeDeleted: true });
  if (!item || item.kind !== "task") return null;
  if (!store.capability.enabled("workspace")) return null;
  return store.workspace.ensure(itemId);
}
