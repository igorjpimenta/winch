import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

// Read per call: a caller may set the environment after this module loads.
export function gitEnv() {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0" };
}

export function cloneExists(gitDir) {
  return existsSync(path.join(gitDir, "HEAD"));
}

// `absent` fresh, `valid` worth leaving alone, `broken` the half-created
// state a killed checkout leaves.
export function treeState(dir) {
  if (!existsSync(dir)) return "absent";
  try {
    execFileSync("git", ["-C", dir, "rev-parse", "--verify", "--quiet", "HEAD"], { stdio: "ignore" });
    return "valid";
  } catch {
    return "broken";
  }
}

export function treeDirty(dir) {
  try {
    return execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=normal"], {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString().trim() !== "";
  } catch {
    return false;
  }
}

// Commits reachable from a winch/* head and from no remote ref: the only
// copy of that work.
export function unpushedBranches(gitDir) {
  let heads;
  try {
    heads = execFileSync("git", ["--git-dir", gitDir, "for-each-ref", "--format=%(refname:short)", "refs/heads/winch/*"], {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString().split("\n").map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
  return heads.filter((branch) => {
    try {
      const count = execFileSync("git", ["--git-dir", gitDir, "rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes"], {
        stdio: ["ignore", "pipe", "ignore"],
      }).toString().trim();
      return Number(count) > 0;
    } catch {
      return false;
    }
  });
}

export function remoteHeads(url, base, { env = gitEnv(), timeoutMs = 30_000 } = {}) {
  return execFileSync("git", ["ls-remote", "--heads", url, `refs/heads/${base}`], {
    timeout: timeoutMs,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  }).toString().trim();
}

export function branchExists(gitDir, branch, env, timeoutMs) {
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

export function removeWorktree({ gitDir, target, env = gitEnv(), timeoutMs }) {
  try { execFileSync("git", ["--git-dir", gitDir, "worktree", "remove", "--force", target], { stdio: "ignore", timeout: timeoutMs, env }); } catch {}
  rmSync(target, { recursive: true, force: true });
  try { execFileSync("git", ["--git-dir", gitDir, "worktree", "prune"], { stdio: "ignore", timeout: timeoutMs, env }); } catch {}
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

export async function syncClone({ gitDir, url, env, timeoutMs }) {
  if (existsSync(path.join(gitDir, "HEAD"))) {
    // Worktrees share the object store, so a fetch is the whole update.
    await exec("git", ["--git-dir", gitDir, "fetch", "--prune", "origin"], { timeout: timeoutMs, env });
  } else {
    rmSync(gitDir, { recursive: true, force: true });
    mkdirSync(path.dirname(gitDir), { recursive: true });
    await exec("git", ["clone", "--bare", url, gitDir], { timeout: timeoutMs, env });
  }
  // Pin only when the value drifted: every checkout asserts these keys and
  // concurrent `git config` writes contend on config.lock, so a redundant
  // write is a failure a no-op avoids. The retry absorbs the read-then-write
  // race between two processes.
  for (const [key, value] of [
    // Heads are task branches and must survive every fetch: pruning
    // refs/heads/* would delete other tasks' branches.
    ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
    // Windows pins: autocrlf would rewrite LF blobs (byte-stable trees),
    // longpaths keeps MAX_PATH from refusing opens.
    ["core.autocrlf", "false"],
    ["core.longpaths", "true"],
  ]) {
    const current = await exec("git", ["--git-dir", gitDir, "config", "--get", key], { timeout: timeoutMs, env }).catch(() => null);
    if (current?.stdout?.trim() === value) continue;
    await retry(() => exec("git", ["--git-dir", gitDir, "config", key, value], { timeout: timeoutMs, env }));
  }
  await exec("git", ["--git-dir", gitDir, "fetch", "--prune", "origin"], { timeout: timeoutMs, env });
}

export async function addWorktree({ gitDir, target, branch, base, timeoutMs, env }) {
  mkdirSync(path.dirname(target), { recursive: true });
  if (existsSync(target)) removeWorktree({ gitDir, target, env, timeoutMs });
  // The start point is a tracking ref: local heads belong to tasks.
  const start = base.startsWith("origin/") ? base : `origin/${base}`;
  const args = branchExists(gitDir, branch, env, timeoutMs)
    ? ["--git-dir", gitDir, "worktree", "add", "--force", target, branch]
    : ["--git-dir", gitDir, "worktree", "add", "-b", branch, target, start];
  // Concurrent binds: git locks .git/worktrees; the loser fails cleanly.
  await retry(() => exec("git", args, { timeout: timeoutMs, env }));
}
