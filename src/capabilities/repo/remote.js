import { createHash } from "node:crypto";
import path from "node:path";

export const DEFAULT_BASE = "main";

// Remotes and branches reach `git` as argv, so anything that could read as an
// option is refused at the edge rather than escaped later. The backslash
// belongs here: on Windows a local remote is a drive path like C:\repos\x.
const REMOTE = /^[A-Za-z0-9._~:\\/@+-]+$/;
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
  } else if ((match = /^file:\/\/(.*)$/.exec(raw))) {
    // A file URL names the same repository as its path, so it takes the same
    // identity. `file://host/path` would silently resolve against the cwd, so
    // it is refused instead of guessed.
    const local = decodeURIComponent(match[1]);
    if (!path.isAbsolute(local)) throw new Error(`repo: file URL must be an absolute path: ${raw}`);
    return trimSlashes(path.resolve(local));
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

// Whatever an operator pasted may authenticate. The identity is already clean
// (userinfo is dropped by `canonicalRemote`), so anything that shows a remote
// to a human or writes it to the ledger goes through here.
export function redactRemote(remote) {
  return String(remote ?? "").replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/i, "$1");
}

// A local-path key slugs to the whole absolute path — over 260 characters
// in total on Windows once the workspace prefix is added, which makes every
// open under the worktree ENOENT (node never uses \\?\ paths). Cap the slug
// and disambiguate with a hash; the key itself remains the identity.
const MAX_SLUG = 80;

export function repoSlug(key) {
  const slug = String(key).replace(/[^A-Za-z0-9._-]+/g, "__").replace(/^_+|_+$/g, "") || "repo";
  if (slug.length <= MAX_SLUG) return slug;
  const hash = createHash("sha1").update(String(key)).digest("hex").slice(0, 8);
  return `${slug.slice(0, MAX_SLUG - 9)}__${hash}`;
}

export function worktreePathFor(workspacePath, key) {
  return path.join(workspacePath, "repos", repoSlug(key));
}
