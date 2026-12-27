import { execFileSync } from "node:child_process";
import path from "node:path";
import { canonicalRemote, redactRemote } from "./remote.js";

// A path remote whose source repository has learned a network remote is the
// same repository under a new name. Interrogating the source is the only way
// to find out: nothing in a bare clone records where its source came from.

function listOriginNames(url) {
  let names;
  try {
    names = execFileSync("git", ["-C", url, "remote"], {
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
  return { ok: true, names };
}

function fetchOriginUrl(url) {
  let out;
  try {
    out = execFileSync("git", ["-C", url, "remote", "get-url", "origin"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).toString().trim();
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  let key;
  try {
    key = canonicalRemote(out);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, url: out, key };
}

function sourceOriginFor(remote, { getRepo }) {
  if (!path.isAbsolute(remote.url)) return { ok: false, reason: "not-a-path" };
  const listed = listOriginNames(remote.url);
  if (!listed.ok) return listed;
  const found = fetchOriginUrl(remote.url);
  if (!found.ok) return found;
  if (found.key === remote.id) return { ok: false, reason: "same" };
  // An identity that already has a row is a second clone of the same
  // repository: merging them would orphan whichever row loses.
  if (getRepo(found.key)) return { ok: false, reason: "exists", key: found.key };
  return { ok: true, key: found.key, url: found.url };
}

function adoptableFor(repoId, { getRepo }) {
  const repo = getRepo(repoId);
  if (!repo) return { adoptable: false, reason: "missing" };
  const found = sourceOriginFor(repo, { getRepo });
  if (!found.ok) return { adoptable: false, reason: found.reason, remotes: found.remotes };
  return { adoptable: true, from: repo.id, to: found.key, url: redactRemote(found.url) };
}

// The clone is kept, not re-cloned: its objects, its refs and every worktree
// stay valid, so an unpushed `winch/*` branch survives the identity change —
// which a rebind to the new URL could not promise.
function setOriginUrl(gitDir, url) {
  try {
    execFileSync("git", ["--git-dir", gitDir, "remote", "set-url", "origin", url], {
      stdio: "ignore",
      timeout: 10_000,
    });
  } catch (err) {
    return String(err?.message ?? err);
  }
  return null;
}

const impl = {
  adopt({ db, appendEvent, getRepo, repoId, at }) {
    const repo = getRepo(repoId);
    if (!repo) return { adopted: false, reason: "missing" };
    const found = sourceOriginFor(repo, { getRepo });
    if (!found.ok) return { adopted: false, reason: found.reason };
    const failed = setOriginUrl(repo.git_dir, found.url);
    if (failed) return { adopted: false, reason: "clone", error: failed };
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
  },
};

export function createAdoption({ db, appendEvent, getRepo }) {
  return {
    sourceOrigin: (remote) => sourceOriginFor(remote, { getRepo }),
    adoptable: (repoId) => adoptableFor(repoId, { getRepo }),
    adopt: (repoId, at) => impl.adopt({ db, appendEvent, getRepo, repoId, at }),
  };
}
