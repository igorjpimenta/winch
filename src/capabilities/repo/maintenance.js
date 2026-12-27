import { rmSync } from "node:fs";
import { gitEnv, removeWorktree, unpushedBranches } from "./git.js";

const impl = {
  drain() { return 0; },
  promote() { return 0; },

  drop({ db, now, appendEvent, get, itemId, at = now(), actor = "system" }) {
    const row = get(itemId);
    if (!row) return null;
    // Unregister before deleting: a worktree removed by `rm` leaves an entry
    // in the shared clone that `prune` would have to sweep later.
    removeWorktree({ gitDir: row.git_dir, target: row.path, env: gitEnv() });
    db.prepare("DELETE FROM repo_checkouts WHERE id=?").run(row.id);
    const item = db.prepare("SELECT status FROM item_state WHERE item_id=?").get(itemId);
    if (item) {
      appendEvent({
        itemId,
        fromStatus: item.status,
        toStatus: item.status,
        kind: "repo.removed",
        actor,
        note: row.path,
        at,
      });
    }
    return row;
  },

  closedActive({ db, now, limit = 50 }) {
    return db.prepare(`
      SELECT w.item_id AS id, c.path
        FROM repo_checkouts c
        JOIN workspaces w ON w.id = c.workspace_id
        JOIN item_state s ON s.item_id = w.item_id
       WHERE s.status IN ('done','cancelled')
         AND s.closed_at IS NOT NULL
         AND s.closed_at <= ?
       ORDER BY s.closed_at ASC
       LIMIT ?
    `).all(now(), limit);
  },

  // The shared clone outlives its tasks by design; only an explicit prune
  // removes it, and only when no checkout still points at it — and only when
  // it holds no branch the network has never seen.
  prune({ db, now, olderThanMs = 0, dryRun = false, force = false, at = now() }) {
    const idle = db.prepare(`
      SELECT r.id, r.git_dir, r.updated_at
        FROM repos r
       WHERE NOT EXISTS (SELECT 1 FROM repo_checkouts c WHERE c.repo_id = r.id)
       ORDER BY r.updated_at ASC
    `).all().filter((row) => olderThanMs <= 0 || row.updated_at <= at - olderThanMs);
    const pruned = [];
    const kept = [];
    for (const row of idle) {
      const branches = unpushedBranches(row.git_dir);
      if (branches.length > 0 && !force) {
        kept.push({ id: row.id, reason: "unpushed", branches });
        continue;
      }
      if (!dryRun) {
        rmSync(row.git_dir, { recursive: true, force: true });
        db.prepare("DELETE FROM repos WHERE id=?").run(row.id);
      }
      pruned.push({ id: row.id, branches, git_dir: row.git_dir });
    }
    return { pruned, kept, dryRun };
  },
};

export function createRepoMaintenance({ db, now, appendEvent, get }) {
  return {
    drain: impl.drain,
    promote: impl.promote,
    drop: (itemId, opts = {}) => impl.drop({ db, now, appendEvent, get, itemId, ...opts }),
    closedActive: (limit = 50) => impl.closedActive({ db, now, limit }),
    prune: (opts = {}) => impl.prune({ db, now, ...opts }),
  };
}
