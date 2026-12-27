import { createHash } from "node:crypto";
import path from "node:path";

export const DEFAULT_BASE = "main";

// Remotes reach git as argv, so anything option-shaped is refused at the
// edge. The backslash: a Windows local remote is a drive path.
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

// file://host/path would resolve against the cwd: refuse rather than
// guess. A plain file URL takes its path's identity.
function canonicalFileRemote(raw, localPart) {
  const local = decodeURIComponent(localPart);
  if (!path.isAbsolute(local)) throw new Error(`repo: file URL must be an absolute path: ${raw}`);
  return trimSlashes(path.resolve(local));
}

// Identity is host and path, not transport: ssh and https clones of the
// same project are one remote.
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
    return canonicalFileRemote(raw, match[1]);
  } else if (path.isAbsolute(raw)) {
    // x.git may be a different repository from x: keep the exact path.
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

// A local-path key slugs to its whole path — past MAX_PATH on Windows every
// open under the tree is ENOENT. Cap + hash disambiguates; the key stays
// the identity.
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
