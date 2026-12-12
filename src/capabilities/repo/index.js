import { existsSync, mkdirSync, rmSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

// `state` is what the last checkout winch ran did, not what the disk says:
// an agent that creates the worktree itself never writes here, so `exists` is
// the live truth and this column only needs to explain a failure.
export const meta = {
  name: "repo",
  kinds: ["task"],
  layer: "checkouts",
  requires: ["workspace"],
  liveStates: ["bound", "ready", "failed"],
  lazy: true,
};

const DEFAULT_BASE = "main";
const CHECKOUT_TIMEOUT_MS = 180_000;

// Remotes and branches reach `git` as argv, so anything that could read as an
// option is refused at the edge rather than escaped later.
const REMOTE = /^[A-Za-z0-9._~:/@+-]+$/;
const BRANCH = /^[A-Za-z0-9._/-]+$/;

export function normalizeRemote(remote) {
  const value = String(remote ?? "").trim();
  if (!value) throw new Error("repo: remote is required");
  if (!REMOTE.test(value) || value.startsWith("-")) throw new Error(`repo: invalid remote: ${value}`);
  return value;
}

export function normalizeBase(base) {
  const value = base === undefined || base === null || base === "" ? DEFAULT_BASE : String(base).trim();
  if (!BRANCH.test(value) || value.startsWith("-") || value.includes("..")) {
    throw new Error(`repo: invalid base branch: ${value}`);
  }
  return value;
}

export function normalizeBranch(branch) {
  const value = String(branch ?? "").trim();
  if (!BRANCH.test(value) || value.startsWith("-") || value.includes("..") || value.endsWith("/")) {
    throw new Error(`repo: invalid branch: ${value}`);
  }
  return value;
}

const trimSlashes = (value) => value.replace(/\/+$/, "");

// A repo is identified by host and path, not by the transport used to reach
// it: the same project cloned over ssh and over https is one remote, one
// clone, many worktrees.
export function canonicalRemote(remote) {
  const raw = normalizeRemote(remote);
  let host = null;
  let port = null;
  let repoPath = null;
  let match;

  if ((match = /^git@([^:/]+):(.+)$/.exec(raw))) {
    host = match[1];
    repoPath = match[2];
  } else if ((match = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\/(.+)$/.exec(raw))) {
    host = match[1];
    port = match[2] ?? null;
    repoPath = match[3];
  } else if ((match = /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\/(.+)$/.exec(raw))) {
    host = match[1];
    port = match[2] ?? null;
    repoPath = match[3];
  } else if ((match = /^file:\/\/(.+)$/.exec(raw))) {
    repoPath = match[1];
  } else if (path.isAbsolute(raw)) {
    // A local repository keeps its exact path: `x.git` may be a different
    // repository from `x`, so the suffix is not stripped here.
    return trimSlashes(path.resolve(raw));
  } else {
    throw new Error(`repo: remote must be a URL, git@host:path, or an absolute path: ${raw}`);
  }

  const clean = trimSlashes(repoPath).replace(/\.git$/i, "").replace(/^\/+/, "");
  if (!clean) throw new Error(`repo: remote has no path: ${raw}`);
  return `${host.toLowerCase()}${port ? `:${port}` : ""}/${clean}`;
}

export function repoSlug(key) {
  const slug = String(key).replace(/[^A-Za-z0-9._-]+/g, "__").replace(/^_+|_+$/g, "");
  return slug || "repo";
}

export function worktreePathFor(workspacePath, key) {
  return path.join(workspacePath, "repos", repoSlug(key));
}

export function createRepoLayer({ core, workspace, defaultRepoRoot }) {
  const { db, now, appendEvent, jsonIn } = core;

  function get(itemId) {
    return db.prepare("SELECT * FROM checkouts WHERE item_id=?").get(itemId) ?? null;
  }

  function getRemote(id) {
    return db.prepare("SELECT * FROM remotes WHERE id=?").get(id) ?? null;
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

  function bind({ itemId, remote, base, branch, at = now() } = {}) {
    if (!enabled("repo")) throw new Error("repo: capability is off");
    const item = db.prepare("SELECT kind FROM items WHERE id=?").get(itemId);
    if (!item) throw new Error(`repo: item not found: ${itemId}`);
    if (item.kind !== "task") throw new Error(`repo: only tasks bind a repo, not a ${item.kind}`);

    const url = normalizeRemote(remote);
    const key = canonicalRemote(url);
    const start = normalizeBase(base);
    const branchName = normalizeBranch(branch ?? `winch/${itemId}`);
    const target = worktreePathFor(owningWorkspace(itemId).path, key);

    const existingRemote = getRemote(key);
    if (existingRemote) {
      // The transport may change while the identity does not; the next fetch
      // then reaches the host over the new one.
      if (existingRemote.url !== url) {
        db.prepare("UPDATE remotes SET url=?, updated_at=? WHERE id=?").run(url, at, key);
      }
    } else {
      db.prepare(`
        INSERT INTO remotes(id, url, git_dir, state, error, last_fetch_at, created_at, updated_at)
        VALUES (?, ?, ?, 'bound', NULL, NULL, ?, ?)
      `).run(key, url, gitDirFor(key), at, at);
    }

    const existing = get(itemId);
    if (existing) {
      // The row is the truth, so a rebind that moves the worktree releases the
      // old one now; otherwise it sits in the workspace unregistered.
      if (existing.path !== target || existing.remote_id !== key) {
        try { execFileSync("git", ["--git-dir", gitDirFor(existing.remote_id), "worktree", "remove", "--force", existing.path], { stdio: "ignore" }); } catch {}
        rmSync(existing.path, { recursive: true, force: true });
      }
      db.prepare(`
        UPDATE checkouts SET remote_id=?, path=?, branch=?, base=?, state='bound', error=NULL, updated_at=?
         WHERE item_id=?
      `).run(key, target, branchName, start, at, itemId);
      record(itemId, `${target} <- ${url} @ ${start} (${branchName})`, at);
      return get(itemId);
    }
    db.prepare(`
      INSERT INTO checkouts(item_id, remote_id, path, branch, base, state, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'bound', NULL, ?, ?)
    `).run(itemId, key, target, branchName, start, at, at);
    record(itemId, `${target} <- ${url} @ ${start} (${branchName})`, at);
    return get(itemId);
  }

  // No state change here, so a wake cannot resurrect a capability that is off
  // and a read never provisions.
  function ensure(itemId) {
    return get(itemId);
  }

  function provision(itemId) {
    const row = get(itemId);
    if (!row) throw new Error(`repo: nothing bound for ${itemId} — bind first`);
    return row;
  }

  function read(itemId) {
    const row = db.prepare(`
      SELECT c.*, r.url AS remote_url
        FROM checkouts c JOIN remotes r ON r.id = c.remote_id
       WHERE c.item_id = ?
    `).get(itemId);
    if (!row) {
      return { remote: null, key: null, base: null, branch: null, path: null, state: null, since: null, exists: false, error: null };
    }
    return {
      remote: row.remote_url,
      key: row.remote_id,
      base: row.base,
      branch: row.branch,
      path: row.path,
      state: row.state,
      since: row.updated_at,
      exists: existsSync(path.join(row.path, ".git")),
      error: row.error ?? null,
    };
  }

  async function retry(fn, attempts = 3, delayMs = 250) {
    let last;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err) {
        last = err;
        if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    throw last;
  }

  async function syncClone(remoteRow, env, timeoutMs, at) {
    const dir = remoteRow.git_dir;
    if (existsSync(path.join(dir, "HEAD"))) {
      // Worktrees share the object store, so a fetch is the whole update.
      await exec("git", ["--git-dir", dir, "fetch", "--prune", "origin"], { timeout: timeoutMs, env });
    } else {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(path.dirname(dir), { recursive: true });
      await exec("git", ["clone", "--bare", remoteRow.url, dir], { timeout: timeoutMs, env });
    }
    // Heads are task branches and must survive every fetch: prune matches the
    // refspec, so a `refs/heads/*:refs/heads/*` spec would delete the branch of
    // every other task on this remote. Tracking refs are the only ones the
    // network owns.
    await exec("git", ["--git-dir", dir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], { timeout: timeoutMs, env });
    await exec("git", ["--git-dir", dir, "fetch", "--prune", "origin"], { timeout: timeoutMs, env });
    db.prepare("UPDATE remotes SET state='ready', error=NULL, last_fetch_at=?, updated_at=? WHERE id=?").run(at, at, remoteRow.id);
  }

  function branchExists(gitDir, branch, env, timeoutMs) {
    try {
      execFileSync("git", ["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
        stdio: "ignore",
        timeout: timeoutMs,
        env,
      });
      return true;
    } catch {
      return false;
    }
  }

  async function addWorktree({ gitDir, target, branch, base, timeoutMs, env }) {
    mkdirSync(path.dirname(target), { recursive: true });
    if (existsSync(target)) {
      try { execFileSync("git", ["--git-dir", gitDir, "worktree", "remove", "--force", target], { stdio: "ignore", timeout: timeoutMs, env }); } catch {}
      rmSync(target, { recursive: true, force: true });
      try { execFileSync("git", ["--git-dir", gitDir, "worktree", "prune"], { stdio: "ignore", timeout: timeoutMs, env }); } catch {}
    }
    // The start point is a tracking ref: local heads belong to tasks.
    const start = base.startsWith("origin/") ? base : `origin/${base}`;
    const args = branchExists(gitDir, branch, env, timeoutMs)
      ? ["--git-dir", gitDir, "worktree", "add", "--force", target, branch]
      : ["--git-dir", gitDir, "worktree", "add", "-b", branch, target, start];
    // Two tasks on one remote can bind at once; git locks .git/worktrees and
    // the loser fails cleanly rather than half-creating a tree.
    await retry(() => exec("git", args, { timeout: timeoutMs, env }));
  }

  async function checkout({ itemId, timeoutMs = CHECKOUT_TIMEOUT_MS, at = now() } = {}) {
    const row = get(itemId);
    if (!row) throw new Error(`repo: nothing bound for ${itemId} — bind first`);
    if (!enabled("repo")) throw new Error("repo: capability is off");

    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const fail = (err, remoteToo) => {
      const message = String(err?.stderr || err?.message || err).trim().split("\n")[0].slice(0, 300);
      if (remoteToo) db.prepare("UPDATE remotes SET state='failed', error=?, updated_at=? WHERE id=?").run(message, at, row.remote_id);
      db.prepare("UPDATE checkouts SET state='failed', error=?, updated_at=? WHERE item_id=?").run(message, at, itemId);
    };
    try {
      await syncClone(getRemote(row.remote_id), env, timeoutMs, at);
    } catch (err) {
      fail(err, true);
      return get(itemId);
    }
    try {
      await addWorktree({
        gitDir: gitDirFor(row.remote_id),
        target: row.path,
        branch: row.branch,
        base: row.base,
        timeoutMs,
        env,
      });
      db.prepare("UPDATE checkouts SET state='ready', error=NULL, updated_at=? WHERE item_id=?").run(at, itemId);
    } catch (err) {
      fail(err, false);
    }
    return get(itemId);
  }

  // A row's state is the checkout, not the toggle. Off means no new bind; it
  // never rewrites a row and never deletes a tree a session is using.
  // Nothing to move: `state` describes the last checkout winch ran, not the
  // toggle, so a disabled capability keeps announcing the rows it has and only
  // stops accepting new binds.
  function drain() { return 0; }
  function promote() { return 0; }

  function drop(itemId, { at = now(), actor = "system" } = {}) {
    const row = get(itemId);
    if (!row) return null;
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    // Unregister before deleting: a worktree removed by `rm` leaves an entry
    // in the shared clone that `prune` would have to sweep later.
    try { execFileSync("git", ["--git-dir", gitDirFor(row.remote_id), "worktree", "remove", "--force", row.path], { stdio: "ignore", env }); } catch {}
    rmSync(row.path, { recursive: true, force: true });
    try { execFileSync("git", ["--git-dir", gitDirFor(row.remote_id), "worktree", "prune"], { stdio: "ignore", env }); } catch {}
    db.prepare("DELETE FROM checkouts WHERE item_id=?").run(itemId);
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
      SELECT c.item_id AS id, c.path
        FROM checkouts c
        JOIN item_state s ON s.item_id = c.item_id
       WHERE s.status IN ('done','cancelled')
         AND s.closed_at IS NOT NULL
         AND s.closed_at <= ?
       ORDER BY s.closed_at ASC
       LIMIT ?
    `).all(now(), limit);
  }

  // The shared clone outlives its tasks by design; only an explicit prune
  // removes it, and only when no checkout still points at it.
  function prune({ olderThanMs = 0, at = now() } = {}) {
    const idle = db.prepare(`
      SELECT r.id, r.git_dir, r.updated_at
        FROM remotes r
       WHERE NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.remote_id = r.id)
       ORDER BY r.updated_at ASC
    `).all().filter((row) => olderThanMs <= 0 || row.updated_at <= at - olderThanMs);
    const removed = [];
    for (const row of idle) {
      rmSync(row.git_dir, { recursive: true, force: true });
      db.prepare("DELETE FROM remotes WHERE id=?").run(row.id);
      removed.push(row.id);
    }
    return removed;
  }

  return { get, getRemote, bind, ensure, provision, read, checkout, drain, promote, drop, closedActive, prune, validate, repoRoot };
}
