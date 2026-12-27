import { mkdirSync, rmSync } from "node:fs";
import { newWorkspaceId } from "../../store/ids.js";

function makeDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

const impl = {
  // Item creation and every wake call this: it must stay idempotent.
  create({ db, now, get, settings, itemId, at = now() }) {
    const existing = get(itemId);
    if (existing) {
      makeDir(existing.path);
      return existing;
    }
    const dir = settings.pathFor(itemId);
    makeDir(dir);
    db.prepare(`
      INSERT INTO workspaces(id, item_id, path, state, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, ?)
    `).run(newWorkspaceId(), itemId, dir, at, at);
    return get(itemId);
  },

  // No state change here, so a wake cannot resurrect a draining layer.
  ensure(ctx) {
    const { get, now, settings, db } = ctx;
    const { itemId, at = now() } = ctx;
    const row = get(itemId);
    if (!row) return impl.create(ctx);
    makeDir(row.path);
    return row;
  },

  drain({ db, now, at = now() }) {
    return db.prepare("UPDATE workspaces SET state='draining', updated_at=? WHERE state='active'").run(at).changes;
  },

  promote({ db, now, at = now() }) {
    return db.prepare("UPDATE workspaces SET state='active', updated_at=? WHERE state='draining'").run(at).changes;
  },

  // A crash between row and directory leaves a row that `ensure` repairs.
  drop({ db, now, appendEvent, get, itemId, at = now(), actor = "system" }) {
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
  },

  // `closed_at` is the clock: a retention window leaves the directory alone
  // until the item has been closed at least that long.
  closedActive({ db, now, settings, limit = 50 }) {
    return db.prepare(`
      SELECT w.item_id AS id, w.path
        FROM workspaces w
        JOIN item_state s ON s.item_id = w.item_id
       WHERE s.status IN ('done','cancelled')
         AND w.state IN ('active','draining')
         AND s.closed_at <= ?
       ORDER BY s.closed_at ASC
       LIMIT ?
    `).all(now() - settings.retentionMs(), limit);
  },
};

export function createWorkspaceLifecycle({ db, now, appendEvent, settings, get }) {
  return {
    create: (opts = {}) => impl.create({ db, now, get, settings, ...opts }),
    ensure: (itemId, opts = {}) => impl.ensure({ db, now, get, settings, itemId, ...opts }),
    drain: (opts = {}) => impl.drain({ db, now, ...opts }),
    promote: (opts = {}) => impl.promote({ db, now, ...opts }),
    drop: (itemId, opts = {}) => impl.drop({ db, now, appendEvent, get, itemId, ...opts }),
    removeDir,
    closedActive: (limit = 50) => impl.closedActive({ db, now, settings, limit }),
  };
}
