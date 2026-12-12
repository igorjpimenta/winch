import { existsSync, mkdirSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

// `state` is what the last checkout winch ran did, not what the disk says:
// an agent that clones by itself never writes here, so `exists` is the live
// truth and this column only needs to explain a failure.
export const meta = {
  name: "repo",
  kinds: ["task"],
  layer: "repos",
  requires: ["workspace"],
  liveStates: ["bound", "ready", "failed"],
  lazy: true,
};

const DEFAULT_BASE = "main";
const CHECKOUT_TIMEOUT_MS = 120_000;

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

export function repoPathFor(workspacePath) {
  return path.join(workspacePath, "repos", "default");
}

export function createRepoLayer({ core, workspace }) {
  const { db, now, appendEvent } = core;

  function get(itemId) {
    return db.prepare("SELECT * FROM repos WHERE item_id=?").get(itemId) ?? null;
  }

  function enabled(name) {
    const row = db.prepare("SELECT enabled FROM capabilities WHERE name=?").get(name);
    return row ? !!row.enabled : true;
  }

  // The checkout is inside the workspace directory, so the dependency is
  // structural: without a workspace row there is no path to own and
  // `workspace.drop` would delete the tree out from under the row.
  function owningWorkspace(itemId) {
    if (!enabled("workspace")) throw new Error("repo: workspace is off — repo cannot exist without it");
    const row = workspace.ensure(itemId);
    if (!row) throw new Error(`repo: no workspace for ${itemId}`);
    return row;
  }

  function validate(next) {
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      throw new Error("repo: config must be an object");
    }
    const keys = Object.keys(next);
    if (keys.length) throw new Error(`repo: unknown config key: ${keys[0]}`);
  }

  // Binding is the one write an operator makes; without an event the ledger
  // cannot answer "when did this task start pointing at that remote".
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

  function bind({ itemId, remote, base, at = now() } = {}) {
    if (!enabled("repo")) throw new Error("repo: capability is off");
    const item = db.prepare("SELECT kind FROM items WHERE id=?").get(itemId);
    if (!item) throw new Error(`repo: item not found: ${itemId}`);
    if (item.kind !== "task") throw new Error(`repo: only tasks bind a repo, not a ${item.kind}`);

    const normalizedRemote = normalizeRemote(remote);
    const normalizedBase = normalizeBase(base);
    const target = repoPathFor(owningWorkspace(itemId).path);
    const existing = get(itemId);

    if (existing) {
      db.prepare(`
        UPDATE repos SET remote=?, base=?, state='bound', error=NULL, updated_at=?
         WHERE item_id=?
      `).run(normalizedRemote, normalizedBase, at, itemId);
      record(itemId, `${existing.path} <- ${normalizedRemote} @ ${normalizedBase}`, at);
      return get(itemId);
    }
    db.prepare(`
      INSERT INTO repos(item_id, remote, base, path, state, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'bound', NULL, ?, ?)
    `).run(itemId, normalizedRemote, normalizedBase, target, at, at);
    record(itemId, `${target} <- ${normalizedRemote} @ ${normalizedBase}`, at);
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
    const row = get(itemId);
    if (!row) {
      return { remote: null, base: null, path: null, state: null, since: null, exists: false, error: null };
    }
    return {
      remote: row.remote,
      base: row.base,
      path: row.path,
      state: row.state,
      since: row.updated_at,
      exists: existsSync(path.join(row.path, ".git")),
      error: row.error ?? null,
    };
  }

  async function checkout({ itemId, timeoutMs = CHECKOUT_TIMEOUT_MS, at = now() } = {}) {
    const row = get(itemId);
    if (!row) throw new Error(`repo: nothing bound for ${itemId} — bind first`);
    if (!enabled("repo")) throw new Error("repo: capability is off");

    const target = row.path;
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    try {
      // A rebind changes the row, not the tree: fetching a checkout whose
      // `origin` is the previous remote would report `ready` for the wrong
      // repository.
      let reuse = false;
      if (existsSync(path.join(target, ".git"))) {
        try {
          const { stdout } = await exec("git", ["-C", target, "remote", "get-url", "origin"], { timeout: timeoutMs, env });
          reuse = stdout.trim() === row.remote;
        } catch {
          reuse = false;
        }
      }
      if (reuse) {
        await exec("git", ["-C", target, "fetch", "--prune", "origin"], { timeout: timeoutMs, env });
      } else {
        if (existsSync(target)) rmSync(target, { recursive: true, force: true });
        mkdirSync(path.dirname(target), { recursive: true });
        await exec("git", ["clone", "--branch", row.base, "--single-branch", row.remote, target], { timeout: timeoutMs, env });
      }
      db.prepare("UPDATE repos SET state='ready', error=NULL, updated_at=? WHERE item_id=?").run(at, itemId);
    } catch (err) {
      const message = String(err?.stderr || err?.message || err).trim().split("\n")[0].slice(0, 300);
      db.prepare("UPDATE repos SET state='failed', error=?, updated_at=? WHERE item_id=?").run(message, at, itemId);
    }
    return get(itemId);
  }

  // A row's state is the checkout, not the toggle. Off means no new bind; it
  // never rewrites a row and never deletes a tree a session is using.
  function drain() { return 0; }
  function promote() { return 0; }

  function drop(itemId, { at = now(), actor = "system" } = {}) {
    const row = get(itemId);
    if (!row) return null;
    rmSync(row.path, { recursive: true, force: true });
    db.prepare("DELETE FROM repos WHERE item_id=?").run(itemId);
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
      SELECT r.item_id AS id, r.path
        FROM repos r
        JOIN item_state s ON s.item_id = r.item_id
       WHERE s.status IN ('done','cancelled')
         AND s.closed_at IS NOT NULL
         AND s.closed_at <= ?
       ORDER BY s.closed_at ASC
       LIMIT ?
    `).all(now(), limit);
  }

  return { get, bind, ensure, provision, read, checkout, drain, promote, drop, closedActive, validate };
}
