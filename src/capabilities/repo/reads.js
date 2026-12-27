import { existsSync } from "node:fs";
import path from "node:path";
import { canonicalRemote, redactRemote } from "./remote.js";
import { treeDirty, treeState, unpushedBranches } from "./git.js";

const impl = {
  read({ db, itemId }) {
    const row = db.prepare(`
      SELECT c.*, r.url AS remote_url
        FROM repo_checkouts c
        JOIN workspaces w ON w.id = c.workspace_id
        JOIN repos r ON r.id = c.repo_id
       WHERE w.item_id = ?
    `).get(itemId);
    if (!row) {
      return { remote: null, key: null, base: null, branch: null, path: null, state: null, since: null, exists: false, error: null };
    }
    return {
      remote: redactRemote(row.remote_url),
      key: row.repo_id,
      base: row.base,
      branch: row.branch,
      path: row.path,
      state: row.state,
      since: row.updated_at,
      exists: existsSync(path.join(row.path, ".git")),
      error: row.error ?? null,
    };
  },

  // The plural read: the operator's "where is everyone", with the disk truth
  // per item. Git runs per row, so this is a command, never a wake.
  list({ db, scope, adoptable, itemId, storyId, epicId, remote }) {
    const scoped = (itemId || storyId || epicId) ? new Set(scope.taskIds({ itemId, storyId, epicId })) : null;
    // Bind canonicalizes the row id, so the filter gets the same treatment;
    // a non-remote string (a typo) falls back to the raw match.
    let remoteKey = remote ?? null;
    if (remoteKey && typeof remoteKey === "string") {
      try { remoteKey = canonicalRemote(remoteKey); } catch {}
    }
    const rows = db.prepare(`
      SELECT c.*, w.item_id AS item_id, r.url AS remote_url, r.git_dir AS git_dir
        FROM repo_checkouts c
        JOIN workspaces w ON w.id = c.workspace_id
        JOIN repos r ON r.id = c.repo_id
       ORDER BY w.item_id
    `).all().filter((row) => (!scoped || scoped.has(row.item_id)) && (!remoteKey || row.repo_id === remoteKey));
    return decorateRows({ rows, adoptable });
  },
};

function decorateRows({ rows, adoptable }) {
  const unpushed = new Map();
  const adoptions = new Map();
  return rows.map((row) => {
    if (!unpushed.has(row.repo_id)) unpushed.set(row.repo_id, unpushedBranches(row.git_dir));
    if (!adoptions.has(row.repo_id)) adoptions.set(row.repo_id, adoptable(row.repo_id));
    const state = treeState(row.path);
    return {
      item_id: row.item_id,
      remote: redactRemote(row.remote_url),
      key: row.repo_id,
      branch: row.branch,
      base: row.base,
      path: row.path,
      state: row.state,
      since: row.updated_at,
      exists: state === "valid",
      dirty: state === "valid" ? treeDirty(row.path) : false,
      remote_unpushed: unpushed.get(row.repo_id),
      adoptable: adoptions.get(row.repo_id).adoptable === true,
      adopt_to: adoptions.get(row.repo_id).adoptable ? adoptions.get(row.repo_id).to : null,
    };
  });
}

export function createRepoReads({ db, scope, adoptable }) {
  return {
    read: (itemId) => impl.read({ db, itemId }),
    list: (opts = {}) => impl.list({ db, scope, adoptable, ...opts }),
  };
}
