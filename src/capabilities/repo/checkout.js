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

export function createRepoCheckout({ db, now, settings, scope, get, getRepo, adopt }) {
  async function checkout({ itemId, force = false, timeoutMs = CHECKOUT_TIMEOUT_MS, at = now(), env: envOverride = null } = {}) {
    let row = get(itemId);
    if (!row) throw new Error(`repo: nothing bound for ${itemId} — bind first`);
    if (!settings.enabled("repo")) throw new Error("repo: capability is off");

    const env = envOverride ?? gitEnv();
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
    const ids = scope.taskIds({ itemId, storyId, epicId });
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
    const ids = scope.taskIds({ itemId, storyId, epicId });
    const results = ids.map((id) => probe({ itemId: id, timeoutMs }));
    return { results, count: results.length, failed: results.filter((r) => !r.ok).length };
  }

  return { checkout, checkoutScope, probe, checkScope };
}
