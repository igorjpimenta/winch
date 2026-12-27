import { markCheckoutReady } from "../../store/repo.js";
import { redactRemote } from "./remote.js";
import { addWorktree, gitEnv, remoteHeads, syncClone, treeDirty, treeState } from "./git.js";

const CHECKOUT_TIMEOUT_MS = 180_000;

// git prints progress before the cause, so the first stderr line is often
// "Cloning into …". The sentence an operator needs is the fatal one.
function gitSentence(err) {
  const lines = String(err?.stderr || err?.message || err).trim()
    .split("\n").map((line) => line.trim()).filter(Boolean);
  return (lines.find((line) => /^(fatal|error):/i.test(line)) ?? lines[0] ?? "git failed").slice(0, 300);
}

// Refusing here is the difference between a retry and a data loss: the caller
// asked for a worktree, and one exists with work in it. A path remote is
// adopted when its source learned a network remote — the operator verb, so the
// identity change happens here and not in a read: a refusal above leaves the
// row exactly as it was.
function prepareCheckout({ db, now, settings, get, adopt, itemId, force, at, envOverride }) {
  let row = get(itemId);
  if (!row) throw new Error(`repo: nothing bound for ${itemId} — bind first`);
  if (!settings.enabled("repo")) throw new Error("repo: capability is off");
  const env = envOverride ?? gitEnv();
  const state = treeState(row.path);
  if (state === "valid" && !force && treeDirty(row.path)) {
    throw new Error(`repo: ${itemId} has uncommitted changes in ${row.path} — commit them, or re-run with --force to discard`);
  }
  const adoption = adopt(row.repo_id, at);
  if (adoption.adopted) row = get(itemId);
  return { row, env, state };
}

const impl = {
  async checkout(ctx) {
    const { db, now, settings, get, getRepo, adopt, itemId, force = false, timeoutMs = CHECKOUT_TIMEOUT_MS, at = now(), env: envOverride = null } = ctx;
    const { row, env, state } = prepareCheckout({ db, now, settings, get, adopt, itemId, force, at, envOverride });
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
      markCheckoutReady(db, row.id, at);
      return get(itemId);
    }
    const worktreeStep = makeWorktreeStep({ db, at });
    await worktreeStep({ row, timeoutMs, env, fail });
    return get(itemId);
  },

  // Bulk checkout keeps going past a failure: the operator asked about a
  // slice, and one dirty tree is not a reason to hide the others.
  async checkoutScope(ctx) {
    const { db, now, settings, scope, get, getRepo, adopt } = ctx;
    const { itemId, storyId, epicId, force = false, timeoutMs = CHECKOUT_TIMEOUT_MS, at = now() } = ctx;
    const ids = scope.taskIds({ itemId, storyId, epicId });
    const results = [];
    for (const id of ids) {
      try {
        const row = await impl.checkout({ ...ctx, itemId: id, force, timeoutMs, at });
        results.push({ item_id: id, ok: row?.state === "ready", state: row?.state ?? null, path: row?.path ?? null, error: row?.error ?? null });
      } catch (err) {
        results.push({ item_id: id, ok: false, state: null, path: get(id)?.path ?? null, error: String(err?.message ?? err) });
      }
    }
    return { results, count: results.length, failed: results.filter((r) => !r.ok).length };
  },

  // The pre-flight the wake cannot do: resolve the remote and the base without
  // cloning anything. Network, so it is an operator verb, never a read.
  probe({ db, now, settings, get, getRepo, adopt, scope, itemId, timeoutMs = 30_000 }) {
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
  },

  checkScope(ctx) {
    const { scope } = ctx;
    const { itemId, storyId, epicId, timeoutMs = 30_000 } = ctx;
    const ids = scope.taskIds({ itemId, storyId, epicId });
    const results = ids.map((id) => impl.probe({ ...ctx, itemId: id, timeoutMs }));
    return { results, count: results.length, failed: results.filter((r) => !r.ok).length };
  },
};

export function createRepoCheckout({ db, now, settings, scope, get, getRepo, adopt }) {
  return {
    checkout: (opts = {}) => impl.checkout({ db, now, settings, get, getRepo, adopt, ...opts }),
    checkoutScope: (opts = {}) => impl.checkoutScope({ db, now, settings, scope, get, getRepo, adopt, ...opts }),
    probe: (opts = {}) => impl.probe({ db, now, settings, get, getRepo, adopt, scope, ...opts }),
    checkScope: (opts = {}) => impl.checkScope({ db, now, settings, scope, get, getRepo, adopt, ...opts }),
  };
}

function makeWorktreeStep({ db, at }) {
  return async function worktreeStep({ row, timeoutMs, env, fail }) {
    try {
      await addWorktree({
        gitDir: row.git_dir,
        target: row.path,
        branch: row.branch,
        base: row.base,
        timeoutMs,
        env,
      });
      markCheckoutReady(db, row.id, at);
    } catch (err) {
      fail(err, false);
    }
  };
}
