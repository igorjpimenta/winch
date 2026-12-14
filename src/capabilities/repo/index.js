import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { newCheckoutId } from "../../ids.js";
import {
  normalizeRemote, normalizeBase, normalizeBranch,
  canonicalRemote, redactRemote, repoSlug, worktreePathFor,
} from "./remote.js";
import {
  addWorktree, cloneExists, gitEnv, remoteHeads, removeWorktree,
  syncClone, treeDirty, treeState, unpushedBranches,
} from "./git.js";
import { createAdoption } from "./adoption.js";

// `state` is what the last checkout winch ran did, not what the disk says:
// an agent that creates the worktree itself never writes here, so `exists` is
// the live truth and this column only needs to explain a failure.
export const meta = {
  name: "repo",
  kinds: ["task"],
  layer: "repo_checkouts",
  // The worktree hangs off the workspace row, so the item lookup goes through
  // the directory that contains it.
  itemKey: { column: "workspace_id", via: "workspaces" },
  requires: ["workspace"],
  liveStates: ["bound", "ready", "failed"],
  // A worktree exists only after checkout succeeded; `bound` is a registered
  // remote and branch with no directory yet, and `failed` is the attempt that
  // did not finish.
  satisfiedStates: ["ready"],
  lazy: true,
  summary: "a git worktree of a shared remote, on a branch of its own",
  satisfiedBy: "bind a remote (winch repo bind) and check it out (winch repo checkout)",
};

const CHECKOUT_TIMEOUT_MS = 180_000;

// git prints progress before the cause, so the first stderr line is often
// "Cloning into …". The sentence an operator needs is the fatal one.
function gitSentence(err) {
  const lines = String(err?.stderr || err?.message || err).trim()
    .split("\n").map((line) => line.trim()).filter(Boolean);
  return (lines.find((line) => /^(fatal|error):/i.test(line)) ?? lines[0] ?? "git failed").slice(0, 300);
}

export function createRepoLayer({ core, workspace, defaultRepoRoot }) {
  const { db, now, appendEvent, jsonIn } = core;

  const { adoptable, adopt } = createAdoption({ db, appendEvent, getRepo });

  // The worktree is keyed to the workspace that holds it, so a task lookup goes
  // through the directory row. `git_dir` comes from the repository's own row and
  // moves only with it, never with the config in force at creation.
  function get(itemId) {
    return db.prepare(`
      SELECT c.*, w.item_id AS item_id, r.git_dir AS git_dir
        FROM repo_checkouts c
        JOIN workspaces w ON w.id = c.workspace_id
        JOIN repos r ON r.id = c.repo_id
       WHERE w.item_id = ?
    `).get(itemId) ?? null;
  }

  function getRepo(id) {
    return db.prepare("SELECT * FROM repos WHERE id=?").get(id) ?? null;
  }

  function enabled(name) {
    const row = db.prepare("SELECT enabled FROM capabilities WHERE name=?").get(name);
    return row ? !!row.enabled : true;
  }

  function config() {
    const row = db.prepare("SELECT config_json FROM capabilities WHERE name='repo'").get();
    return jsonIn(row?.config_json) ?? {};
  }

  function repoRoot() {
    const configured = config().repoRoot;
    if (typeof configured !== "string" || configured.trim() === "") return defaultRepoRoot;
    return path.resolve(configured);
  }

  function gitDirFor(key) {
    return path.join(repoRoot(), `${repoSlug(key)}.git`);
  }

  function validate(next) {
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      throw new Error("repo: config must be an object");
    }
    for (const key of Object.keys(next)) {
      if (key !== "repoRoot") throw new Error(`repo: unknown config key: ${key}`);
    }
    if (next.repoRoot !== undefined) {
      if (typeof next.repoRoot !== "string" || next.repoRoot.trim() === "") {
        throw new Error("repo: config.repoRoot must be a non-empty string");
      }
      if (!path.isAbsolute(next.repoRoot)) throw new Error(`repo: config.repoRoot must be absolute: ${next.repoRoot}`);
    }
  }

  // The worktree is inside the workspace directory, so the dependency is
  // structural: without a workspace row there is no path to own and
  // `workspace.drop` would delete the tree out from under the row.
  function owningWorkspace(itemId) {
    if (!enabled("workspace")) throw new Error("repo: workspace is off — repo cannot exist without it");
    const row = workspace.ensure(itemId);
    if (!row) throw new Error(`repo: no workspace for ${itemId}`);
    return row;
  }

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

  // A story binds its tasks, an epic the tasks under its stories. `--item` is
  // the same function with one element, so the bulk path cannot diverge.
  function taskIds({ itemId, storyId, epicId } = {}) {
    if (itemId) return [itemId];
    if (storyId) {
      const story = db.prepare("SELECT kind FROM items WHERE id=?").get(storyId);
      if (!story) throw new Error(`repo: item not found: ${storyId}`);
      if (story.kind !== "story") throw new Error(`repo: --story takes a story, not a ${story.kind}`);
      return db.prepare("SELECT id FROM items WHERE parent_id=? AND kind='task' ORDER BY id").all(storyId).map((r) => r.id);
    }
    if (epicId) {
      const epic = db.prepare("SELECT kind FROM items WHERE id=?").get(epicId);
      if (!epic) throw new Error(`repo: item not found: ${epicId}`);
      if (epic.kind !== "epic") throw new Error(`repo: --epic takes an epic, not a ${epic.kind}`);
      return db.prepare(`
        SELECT id FROM items
         WHERE kind='task' AND parent_id IN (SELECT id FROM items WHERE parent_id=? AND kind='story')
         ORDER BY id
      `).all(epicId).map((r) => r.id);
    }
    throw new Error("repo: one of --item, --story or --epic is required");
  }

  // `bind --remote` accepts a URL or a key `repo remote add` already recorded,
  // so a slice can be bound without retyping the transport.
  function resolveRemote(remote) {
    const key = String(remote ?? "").trim();
    const known = key ? getRepo(key) : null;
    if (known) return { url: normalizeRemote(known.url), key: known.id };
    const url = normalizeRemote(key);
    return { url, key: canonicalRemote(url) };
  }

  function bind({ itemId, remote, base, branch, force = false, at = now() } = {}) {
    if (!enabled("repo")) throw new Error("repo: capability is off");
    const item = db.prepare("SELECT kind FROM items WHERE id=?").get(itemId);
    if (!item) throw new Error(`repo: item not found: ${itemId}`);
    if (item.kind !== "task") throw new Error(`repo: only tasks bind a repo, not a ${item.kind}`);

    const { url, key } = resolveRemote(remote);
    const start = normalizeBase(base);
    const branchName = normalizeBranch(branch ?? `winch/${itemId}`);
    const ws = owningWorkspace(itemId);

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
      `).run(key, url, gitDirFor(key), at, at);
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
          gitDir: previous?.git_dir ?? gitDirFor(existing.repo_id),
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
    const ids = taskIds({ itemId, storyId, epicId });
    const rows = ids.map((id) => bind({ itemId: id, remote, base, branch, force, at }));
    return { bound: rows, count: rows.length };
  }

  // No state change here, so a wake cannot resurrect a capability that is off
  // and a read never provisions.
  function ensure(itemId) {
    return get(itemId);
  }

  // `capability provision` creates a layer the item is missing; a checkout is
  // made by `repo checkout` because it needs the network. Saying so beats
  // returning the row and looking like it did something.
  function provision() {
    throw new Error("repo: has no provision step — use `winch repo checkout`");
  }

  function read(itemId) {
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
  }

  async function checkout({ itemId, force = false, timeoutMs = CHECKOUT_TIMEOUT_MS, at = now() } = {}) {
    let row = get(itemId);
    if (!row) throw new Error(`repo: nothing bound for ${itemId} — bind first`);
    if (!enabled("repo")) throw new Error("repo: capability is off");

    const env = gitEnv();
    const state = treeState(row.path);
    // Refusing here is the difference between a retry and a data loss: the
    // caller asked for a worktree, and one exists with work in it.
    if (state === "valid" && !force && treeDirty(row.path)) {
      throw new Error(`repo: ${itemId} has uncommitted changes in ${row.path} — commit them, or re-run with --force to discard`);
    }

    // A path remote is adopted when its source learned a network remote. This
    // is the operator verb, so the identity change happens here and not in a
    // read: a refusal above leaves the row exactly as it was.
    const adoption = adopt(row.repo_id, at);
    if (adoption.adopted) row = get(itemId);

    const fail = (err, remoteToo) => {
      const message = gitSentence(err);
      if (remoteToo) db.prepare("UPDATE repos SET state='failed', error=?, updated_at=? WHERE id=?").run(message, at, row.repo_id);
      db.prepare("UPDATE repo_checkouts SET state='failed', error=?, updated_at=? WHERE id=?").run(message, at, row.id);
    };
    const remote = getRepo(row.repo_id);
    try {
      await syncClone({ gitDir: remote.git_dir, url: remote.url, env, timeoutMs });
      db.prepare("UPDATE repos SET state='ready', error=NULL, last_fetch_at=?, updated_at=? WHERE id=?").run(at, at, remote.id);
    } catch (err) {
      fail(err, true);
      return get(itemId);
    }
    if (state === "valid" && !force) {
      // A clean tree on the task's own branch has nothing to converge: fetch
      // the clone, leave the working tree exactly as the session left it.
      db.prepare("UPDATE repo_checkouts SET state='ready', error=NULL, updated_at=? WHERE id=?").run(at, row.id);
      return get(itemId);
    }
    try {
      await addWorktree({
        gitDir: row.git_dir,
        target: row.path,
        branch: row.branch,
        base: row.base,
        timeoutMs,
        env,
      });
      db.prepare("UPDATE repo_checkouts SET state='ready', error=NULL, updated_at=? WHERE id=?").run(at, row.id);
    } catch (err) {
      fail(err, false);
    }
    return get(itemId);
  }

  // Bulk checkout keeps going past a failure: the operator asked about a
  // slice, and one dirty tree is not a reason to hide the others.
  async function checkoutScope({ itemId, storyId, epicId, force = false, timeoutMs = CHECKOUT_TIMEOUT_MS, at = now() } = {}) {
    const ids = taskIds({ itemId, storyId, epicId });
    const results = [];
    for (const id of ids) {
      try {
        const row = await checkout({ itemId: id, force, timeoutMs, at });
        results.push({ item_id: id, ok: row?.state === "ready", state: row?.state ?? null, path: row?.path ?? null, error: row?.error ?? null });
      } catch (err) {
        results.push({ item_id: id, ok: false, state: null, path: get(id)?.path ?? null, error: String(err?.message ?? err) });
      }
    }
    return { results, count: results.length, failed: results.filter((r) => !r.ok).length };
  }

  // The pre-flight the wake cannot do: resolve the remote and the base without
  // cloning anything. Network, so it is an operator verb, never a read.
  function probe({ itemId, timeoutMs = 30_000 } = {}) {
    const row = get(itemId);
    if (!row) throw new Error(`repo: nothing bound for ${itemId} — bind first`);
    const remote = getRepo(row.repo_id);
    const base = row.base.startsWith("origin/") ? row.base.slice("origin/".length) : row.base;
    try {
      const out = remoteHeads(remote.url, base, { timeoutMs });
      if (!out) throw new Error(`base branch not found: ${base}`);
      return { item_id: itemId, remote: redactRemote(remote.url), base, ok: true, error: null };
    } catch (err) {
      return { item_id: itemId, remote: redactRemote(remote.url), base, ok: false, error: gitSentence(err) };
    }
  }

  function checkScope({ itemId, storyId, epicId, timeoutMs = 30_000 } = {}) {
    const ids = taskIds({ itemId, storyId, epicId });
    const results = ids.map((id) => probe({ itemId: id, timeoutMs }));
    return { results, count: results.length, failed: results.filter((r) => !r.ok).length };
  }

  // A row's state is the checkout, not the toggle: switching the capability off
  // stops new binds, keeps announcing the rows it has, and never deletes a tree
  // a session is using — so a toggle has nothing to move.
  function drain() { return 0; }
  function promote() { return 0; }

  function drop(itemId, { at = now(), actor = "system" } = {}) {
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
  }

  function closedActive(limit = 50) {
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
  }

  // The shared clone outlives its tasks by design; only an explicit prune
  // removes it, and only when no checkout still points at it — and only when
  // it holds no branch the network has never seen.
  function prune({ olderThanMs = 0, dryRun = false, force = false, at = now() } = {}) {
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
  }

  // `state` is what the last clone or fetch did; it is never rewritten when the
  // bare clone disappears under it, so a read has to stat the directory.
  function remoteAdd({ remote, at = now() } = {}) {
    const { url, key } = resolveRemote(remote);
    const existing = getRepo(key);
    if (existing) {
      if (existing.url !== url) db.prepare("UPDATE repos SET url=?, updated_at=? WHERE id=?").run(url, at, key);
      const row = getRepo(key);
      return { ...row, url: redactRemote(row.url), exists: cloneExists(row.git_dir) };
    }
    db.prepare(`
      INSERT INTO repos(id, url, git_dir, state, error, last_fetch_at, created_at, updated_at)
      VALUES (?, ?, ?, 'bound', NULL, NULL, ?, ?)
    `).run(key, url, gitDirFor(key), at, at);
    return { ...getRepo(key), url: redactRemote(url), exists: cloneExists(gitDirFor(key)) };
  }

  function remoteList() {
    return db.prepare(`
      SELECT r.*, (SELECT COUNT(*) FROM repo_checkouts c WHERE c.repo_id = r.id) AS checkouts
        FROM repos r ORDER BY r.id
    `).all().map((row) => ({
      id: row.id,
      url: redactRemote(row.url),
      git_dir: row.git_dir,
      state: row.state,
      exists: cloneExists(row.git_dir),
      since: row.updated_at,
      last_fetch_at: row.last_fetch_at ?? null,
      checkouts: row.checkouts,
      unpushed: unpushedBranches(row.git_dir),
      adoptable: adoptable(row.id).adoptable === true,
    }));
  }

  // The plural read: the operator's "where is everyone", with the disk truth
  // per item. Git runs per row, so this is a command, never a wake.
  function list({ itemId, storyId, epicId, remote } = {}) {
    const scoped = (itemId || storyId || epicId) ? new Set(taskIds({ itemId, storyId, epicId })) : null;
    const rows = db.prepare(`
      SELECT c.*, w.item_id AS item_id, r.url AS remote_url, r.git_dir AS git_dir
        FROM repo_checkouts c
        JOIN workspaces w ON w.id = c.workspace_id
        JOIN repos r ON r.id = c.repo_id
       ORDER BY w.item_id
    `).all().filter((row) => (!scoped || scoped.has(row.item_id)) && (!remote || row.repo_id === remote));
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

  return {
    get, getRepo, adoptable, bind, bindScope, ensure, provision, read, list,
    checkout, checkoutScope, checkScope, remoteAdd, remoteList,
    drain, promote, drop, closedActive, prune, validate, repoRoot,
  };
}
