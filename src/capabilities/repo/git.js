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

// A worktree that a session is using must never be recreated by a repeated
// command: `absent` is the fresh case, `valid` is a tree worth leaving alone,
// and `broken` is the half-created state a killed checkout leaves behind.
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

// Branches nobody else has: commits reachable from a `winch/*` head but from
// no remote ref. A clone in this state is the only copy of that work.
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
  // Heads are task branches and must survive every fetch: prune matches the
  // refspec, so a `refs/heads/*:refs/heads/*` spec would delete the branch of
  // every other task on this remote. Tracking refs are the only ones the
  // network owns.
  await exec("git", ["--git-dir", gitDir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], { timeout: timeoutMs, env });
  // Byte-stable working trees: git-for-Windows defaults to autocrlf and would
  // rewrite LF blobs on checkout, so committed content would differ between
  // platforms. Long paths: a runner's temp tree plus a slugged local remote
  // can exceed MAX_PATH; git then refuses operations node itself would
  // tolerate. The clone pins both; fetches re-assert them.
  await exec("git", ["--git-dir", gitDir, "config", "core.autocrlf", "false"], { timeout: timeoutMs, env });
  await exec("git", ["--git-dir", gitDir, "config", "core.longpaths", "true"], { timeout: timeoutMs, env });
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
  // Two tasks on one remote can bind at once; git locks .git/worktrees and
  // the loser fails cleanly rather than half-creating a tree.
  await retry(() => exec("git", args, { timeout: timeoutMs, env }));
}
