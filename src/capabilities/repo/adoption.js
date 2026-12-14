import { execFileSync } from "node:child_process";
import path from "node:path";
import { canonicalRemote, redactRemote } from "./remote.js";

// A path remote whose source repository has learned a network remote is the
// same repository under a new name. Interrogating the source is the only way
// to find out: nothing in a bare clone records where its source came from.
export function createAdoption({ db, appendEvent, getRepo }) {
  function sourceOrigin(remote) {
    if (!path.isAbsolute(remote.url)) return { ok: false, reason: "not-a-path" };
    let names;
    try {
      names = execFileSync("git", ["-C", remote.url, "remote"], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000,
      }).toString().split("\n").map((line) => line.trim()).filter(Boolean);
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    if (!names.includes("origin")) return { ok: false, reason: "no-origin" };
    // origin plus upstream is a fork question, and a guess would silently point
    // the task at the wrong repository.
    if (names.length > 1) return { ok: false, reason: "ambiguous", remotes: names };
    let url;
    try {
      url = execFileSync("git", ["-C", remote.url, "remote", "get-url", "origin"], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000,
      }).toString().trim();
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    let key;
    try {
      key = canonicalRemote(url);
    } catch {
      return { ok: false, reason: "invalid" };
    }
    if (key === remote.id) return { ok: false, reason: "same" };
    // An identity that already has a row is a second clone of the same
    // repository: merging them would orphan whichever row loses.
    if (getRepo(key)) return { ok: false, reason: "exists", key };
    return { ok: true, key, url };
  }

  function adoptable(repoId) {
    const repo = getRepo(repoId);
    if (!repo) return { adoptable: false, reason: "missing" };
    const found = sourceOrigin(repo);
    if (!found.ok) return { adoptable: false, reason: found.reason, remotes: found.remotes };
    return { adoptable: true, from: repo.id, to: found.key, url: redactRemote(found.url) };
  }

  // The clone is kept, not re-cloned: its objects, its refs and every worktree
  // stay valid, so an unpushed `winch/*` branch survives the identity change —
  // which a rebind to the new URL could not promise.
  function adopt(repoId, at) {
    const repo = getRepo(repoId);
    if (!repo) return { adopted: false, reason: "missing" };
    const found = sourceOrigin(repo);
    if (!found.ok) return { adopted: false, reason: found.reason };
    try {
      execFileSync("git", ["--git-dir", repo.git_dir, "remote", "set-url", "origin", found.url], {
        stdio: "ignore",
        timeout: 10_000,
      });
    } catch (err) {
      return { adopted: false, reason: "clone", error: String(err?.message ?? err) };
    }
    db.prepare("UPDATE repos SET id=?, url=?, updated_at=? WHERE id=?").run(found.key, found.url, at, repoId);
    const items = db.prepare(`
      SELECT w.item_id AS id FROM repo_checkouts c JOIN workspaces w ON w.id = c.workspace_id WHERE c.repo_id = ?
    `).all(found.key).map((row) => row.id);
    for (const itemId of items) {
      const item = db.prepare("SELECT status FROM item_state WHERE item_id=?").get(itemId);
      if (!item) continue;
      appendEvent({
        itemId,
        fromStatus: item.status,
        toStatus: item.status,
        kind: "repo.adopted",
        actor: "system",
        note: `${repoId} -> ${found.key}`,
        at,
      });
    }
    return { adopted: true, from: repoId, to: found.key, url: redactRemote(found.url), items: items.length };
  }

  return { sourceOrigin, adoptable, adopt };
}
