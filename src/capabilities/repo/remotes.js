import { normalizeRemote, canonicalRemote, redactRemote } from "./remote.js";
import { cloneExists, unpushedBranches } from "./git.js";

// `bind --remote` accepts a URL or a key `capability repo remote add` already
// recorded, so a slice can be bound without retyping the transport.
function resolveRemoteFor({ getRepo, remote }) {
  const key = String(remote ?? "").trim();
  const known = key ? getRepo(key) : null;
  if (known) return { url: normalizeRemote(known.url), key: known.id };
  const url = normalizeRemote(key);
  return { url, key: canonicalRemote(url) };
}

const impl = {
  // `state` is what the last clone or fetch did; it is never rewritten when the
  // bare clone disappears under it, so a read has to stat the directory.
  remoteAdd({ db, now, settings, getRepo, remote, at = now() }) {
    const { url, key } = resolveRemoteFor({ getRepo, remote });
    const existing = getRepo(key);
    if (existing) {
      if (existing.url !== url) db.prepare("UPDATE repos SET url=?, updated_at=? WHERE id=?").run(url, at, key);
      const row = getRepo(key);
      return { ...row, url: redactRemote(row.url), exists: cloneExists(row.git_dir) };
    }
    db.prepare(`
      INSERT INTO repos(id, url, git_dir, state, error, last_fetch_at, created_at, updated_at)
      VALUES (?, ?, ?, 'bound', NULL, NULL, ?, ?)
    `).run(key, url, settings.gitDirFor(key), at, at);
    return { ...getRepo(key), url: redactRemote(url), exists: cloneExists(settings.gitDirFor(key)) };
  },

  remoteList({ db, getRepo, adoptable }) {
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
  },
};

export function createRepoRemotes({ db, now, settings, getRepo, adoptable }) {
  return {
    resolveRemote: (remote) => resolveRemoteFor({ getRepo, remote }),
    remoteAdd: (opts = {}) => impl.remoteAdd({ db, now, settings, getRepo, ...opts }),
    remoteList: () => impl.remoteList({ db, getRepo, adoptable }),
  };
}
