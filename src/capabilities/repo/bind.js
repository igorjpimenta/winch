import { newCheckoutId } from "../../store/ids.js";
import { normalizeBase, normalizeBranch, redactRemote, worktreePathFor } from "./remote.js";
import { gitEnv, removeWorktree, treeDirty, treeState } from "./git.js";

export function createRepoBind({ db, now, appendEvent, settings, scope, remotes, get, getRepo }) {
  function record(itemId, note, at) {
    const item = db.prepare("SELECT status FROM item_state WHERE item_id=?").get(itemId);
    if (!item) return;
    appendEvent({
      itemId,
      fromStatus: item.status,
      toStatus: item.status,
      kind: "repo.bound",
      actor: "operator",
      note,
      at,
    });
  }

  function bind({ itemId, remote, base, branch, force = false, at = now() } = {}) {
    if (!settings.enabled("repo")) throw new Error("repo: capability is off");
    const item = db.prepare("SELECT kind FROM items WHERE id=?").get(itemId);
    if (!item) throw new Error(`repo: item not found: ${itemId}`);
    if (item.kind !== "task") throw new Error(`repo: only tasks bind a repo, not a ${item.kind}`);

    const { url, key } = remotes.resolveRemote(remote);
    const start = normalizeBase(base);
    const branchName = normalizeBranch(branch ?? `winch/${itemId}`);
    const ws = scope.owningWorkspace(itemId);

    const existingRemote = getRepo(key);
    if (existingRemote) {
      // The transport may change while the identity does not; the next fetch
      // then reaches the host over the new one.
      if (existingRemote.url !== url) {
        db.prepare("UPDATE repos SET url=?, updated_at=? WHERE id=?").run(url, at, key);
      }
    } else {
      db.prepare(`
        INSERT INTO repos(id, url, git_dir, state, error, last_fetch_at, created_at, updated_at)
        VALUES (?, ?, ?, 'bound', NULL, NULL, ?, ?)
      `).run(key, url, settings.gitDirFor(key), at, at);
    }

    const existing = get(itemId);
    // The stored path is where the tree is; it is only re-derived when the
    // repository itself changes. Adoption rewrites the key without moving the
    // tree, so a repeat bind must not treat that path as stale.
    const target = existing && existing.repo_id === key ? existing.path : worktreePathFor(ws.path, key);
    if (existing) {
      const unchanged = existing.repo_id === key && existing.path === target
        && existing.branch === branchName && existing.base === start;
      // A repeat that changes nothing is a no-op, not a reset: the tree is
      // still there and `state` must keep saying so.
      if (unchanged) return existing;
      // Moving a tree destroys whatever is in it, so it needs the same guard
      // the checkout has.
      if (treeState(existing.path) === "valid" && treeDirty(existing.path) && !force) {
        throw new Error(`repo: ${itemId} has uncommitted changes in ${existing.path} — commit them, or re-run with --force to discard`);
      }
      if (existing.repo_id !== key) {
        const previous = getRepo(existing.repo_id);
        removeWorktree({
          gitDir: previous?.git_dir ?? settings.gitDirFor(existing.repo_id),
          target: existing.path,
          env: gitEnv(),
        });
      }
      db.prepare(`
        UPDATE repo_checkouts SET repo_id=?, path=?, branch=?, base=?, state='bound', error=NULL, updated_at=?
         WHERE id=?
      `).run(key, target, branchName, start, at, existing.id);
      record(itemId, `${target} <- ${redactRemote(url)} @ ${start} (${branchName})`, at);
      return get(itemId);
    }
    db.prepare(`
      INSERT INTO repo_checkouts(id, workspace_id, repo_id, path, branch, base, state, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'bound', NULL, ?, ?)
    `).run(newCheckoutId(), ws.id, key, target, branchName, start, at, at);
    record(itemId, `${target} <- ${redactRemote(url)} @ ${start} (${branchName})`, at);
    return get(itemId);
  }

  function bindScope({ itemId, storyId, epicId, remote, base, branch, force = false, at = now() } = {}) {
    const ids = scope.taskIds({ itemId, storyId, epicId });
    const rows = ids.map((id) => bind({ itemId: id, remote, base, branch, force, at }));
    return { bound: rows, count: rows.length };
  }

  return { bind, bindScope };
}
