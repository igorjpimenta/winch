import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  gitEnv,
  cloneExists,
  treeState,
  treeDirty,
  unpushedBranches,
  remoteHeads,
  branchExists,
  removeWorktree,
  syncClone,
  addWorktree,
} from "../../../../../src/capabilities/repo/git.js";

const PINNED_ENV = {
  GIT_AUTHOR_NAME: "winch-test",
  GIT_AUTHOR_EMAIL: "winch@test.invalid",
  GIT_COMMITTER_NAME: "winch-test",
  GIT_COMMITTER_EMAIL: "winch@test.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
const savedEnv = {};
for (const [key, value] of Object.entries(PINNED_ENV)) {
  savedEnv[key] = process.env[key];
  process.env[key] = value;
}
after(() => {
  for (const key of Object.keys(PINNED_ENV)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const GIT_ENV = { ...process.env, ...PINNED_ENV };

function git(args, opts = {}) {
  return execFileSync("git", args, { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
}

function tempDir(t, prefix = "winch-git-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeOrigin(t) {
  const dir = tempDir(t);
  const work = path.join(dir, "work");
  mkdirSync(work, { recursive: true });
  git(["init", "-q", "-b", "main", work]);
  writeFileSync(path.join(work, "README.md"), "hello\n");
  git(["-C", work, "add", "."]);
  git(["-C", work, "commit", "-qm", "init"]);
  const bare = path.join(dir, "origin.git");
  git(["clone", "-q", "--bare", work, bare]);
  git(["-C", bare, "remote", "remove", "origin"]);
  return { dir, work, bare };
}

function commitIn(work, file, content, message) {
  writeFileSync(path.join(work, file), content);
  git(["-C", work, "add", "."]);
  git(["-C", work, "commit", "-qm", message]);
  return git(["-C", work, "rev-parse", "HEAD"]);
}

test("gitEnv copies the process environment with terminal prompts disabled", (t) => {
  process.env.WINCH_GIT_ENV_MARKER = "present";
  t.after(() => { delete process.env.WINCH_GIT_ENV_MARKER; });

  const first = gitEnv();
  assert.equal(first.GIT_TERMINAL_PROMPT, "0");
  assert.equal(first.WINCH_GIT_ENV_MARKER, "present");
  first.MUTATED = "yes";
  assert.notEqual(gitEnv(), first);
  assert.equal(gitEnv().MUTATED, undefined);
});

test("cloneExists checks for a bare clone HEAD marker", (t) => {
  const dir = tempDir(t);
  assert.equal(cloneExists(dir), false);
  assert.equal(cloneExists(path.join(dir, "missing")), false);
  mkdirSync(path.join(dir, "empty"));
  assert.equal(cloneExists(path.join(dir, "empty")), false);
  writeFileSync(path.join(dir, "empty", "HEAD"), "ref: refs/heads/main\n");
  assert.equal(cloneExists(path.join(dir, "empty")), true);
});

test("treeState distinguishes absent, broken and valid trees", (t) => {
  const dir = tempDir(t);
  const absent = path.join(dir, "absent");
  assert.equal(treeState(absent), "absent");

  const plain = path.join(dir, "plain");
  mkdirSync(plain);
  writeFileSync(path.join(plain, "file.txt"), "x\n");
  assert.equal(treeState(plain), "broken");

  const emptyRepo = path.join(dir, "empty-repo");
  mkdirSync(emptyRepo);
  git(["init", "-q", emptyRepo]);
  assert.equal(treeState(emptyRepo), "broken");

  const validRepo = path.join(dir, "valid-repo");
  mkdirSync(validRepo);
  git(["init", "-q", "-b", "main", validRepo]);
  writeFileSync(path.join(validRepo, "README.md"), "x\n");
  git(["-C", validRepo, "add", "."]);
  git(["-C", validRepo, "commit", "-qm", "init"]);
  assert.equal(treeState(validRepo), "valid");
});

test("treeDirty reports tracked, staged and untracked changes and tolerates bad paths", (t) => {
  const dir = tempDir(t);
  const work = path.join(dir, "work");
  mkdirSync(work);
  git(["init", "-q", "-b", "main", work]);
  writeFileSync(path.join(work, "tracked.txt"), "one\n");
  git(["-C", work, "add", "."]);
  git(["-C", work, "commit", "-qm", "init"]);

  assert.equal(treeDirty(work), false);
  writeFileSync(path.join(work, "untracked.txt"), "new\n");
  assert.equal(treeDirty(work), true);
  rmSync(path.join(work, "untracked.txt"));
  assert.equal(treeDirty(work), false);
  writeFileSync(path.join(work, "tracked.txt"), "two\n");
  assert.equal(treeDirty(work), true);
  git(["-C", work, "add", "tracked.txt"]);
  assert.equal(treeDirty(work), true);
  assert.equal(treeDirty(path.join(dir, "missing")), false);
  mkdirSync(path.join(dir, "plain"));
  assert.equal(treeDirty(path.join(dir, "plain")), false);
});

test("unpushedBranches finds winch branches absent from remote refs", (t) => {
  const { work, bare } = makeOrigin(t);
  const dir = path.dirname(bare);
  const local = path.join(dir, "local.git");
  git(["clone", "-q", "--bare", bare, local]);
  git(["--git-dir", local, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
  git(["--git-dir", local, "fetch", "-q", "origin"]);

  const first = git(["-C", work, "rev-parse", "HEAD"]);
  git(["-C", work, "branch", "winch/synced"]);
  git(["-C", work, "push", "-q", local, "winch/synced"]);
  git(["-C", work, "branch", "feature/unpushed"]);
  const second = commitIn(work, "second.txt", "two\n", "second");
  git(["-C", work, "push", "-q", local, "HEAD:refs/heads/winch/unpushed"]);
  git(["-C", work, "branch", "-D", "feature/unpushed"]);

  assert.deepEqual(unpushedBranches(local), ["winch/unpushed"]);
  assert.equal(git(["--git-dir", local, "rev-parse", "refs/heads/winch/synced"]), first);
  assert.equal(git(["--git-dir", local, "rev-parse", "refs/heads/winch/unpushed"]), second);

  git(["--git-dir", local, "update-ref", "-d", "refs/heads/winch/unpushed"]);
  assert.deepEqual(unpushedBranches(local), []);
  assert.deepEqual(unpushedBranches(path.join(dir, "missing.git")), []);
  assert.deepEqual(unpushedBranches(work), []);
});

test("remoteHeads lists the requested base ref from a remote", (t) => {
  const { work, bare } = makeOrigin(t);
  const head = git(["-C", work, "rev-parse", "HEAD"]);

  const out = remoteHeads(bare, "main");
  assert.equal(out.includes(`${head}\trefs/heads/main`), true);
  assert.equal(remoteHeads(bare, "missing"), "");
  assert.throws(() => remoteHeads(path.join(path.dirname(bare), "missing.git"), "main"));
});

test("branchExists checks local heads in a git dir", (t) => {
  const { work, bare } = makeOrigin(t);
  const local = path.join(path.dirname(bare), "local.git");
  git(["clone", "-q", "--bare", bare, local]);
  git(["-C", work, "branch", "winch/feature"]);
  git(["-C", work, "push", "-q", local, "winch/feature"]);

  assert.equal(branchExists(local, "winch/feature", GIT_ENV, 5000), true);
  assert.equal(branchExists(local, "winch/missing", GIT_ENV, 5000), false);
  assert.equal(branchExists(path.join(path.dirname(bare), "missing.git"), "main", GIT_ENV, 5000), false);
});

test("removeWorktree deletes the directory and prunes its registration", (t) => {
  const { work } = makeOrigin(t);
  const target = path.join(path.dirname(work), "wt");
  git(["-C", work, "worktree", "add", "-q", "-b", "theme", target]);
  assert.equal(existsSync(target), true);

  removeWorktree({ gitDir: path.join(work, ".git"), target, env: GIT_ENV });
  assert.equal(existsSync(target), false);
  const listed = git(["-C", work, "worktree", "list", "--porcelain"]);
  assert.equal(listed.includes("theme"), false);

  const stray = path.join(path.dirname(work), "stray");
  mkdirSync(stray);
  writeFileSync(path.join(stray, "file.txt"), "x\n");
  removeWorktree({ gitDir: path.join(path.dirname(work), "missing.git"), target: stray, env: GIT_ENV, timeoutMs: 5000 });
  assert.equal(existsSync(stray), false);
});

test("syncClone clones a bare mirror, repairs the refspec and preserves local task branches", async (t) => {
  const { work, bare } = makeOrigin(t);
  const root = path.dirname(bare);
  const gitDir = path.join(root, "nested", "clone.git");

  await syncClone({ gitDir, url: bare, env: GIT_ENV, timeoutMs: 30_000 });
  assert.equal(cloneExists(gitDir), true);
  assert.equal(
    git(["--git-dir", gitDir, "config", "remote.origin.fetch"]),
    "+refs/heads/*:refs/remotes/origin/*",
  );
  assert.equal(git(["--git-dir", gitDir, "rev-parse", "refs/remotes/origin/main"]), git(["-C", work, "rev-parse", "HEAD"]));

  const keep = git(["--git-dir", gitDir, "rev-parse", "HEAD"]);
  git(["--git-dir", gitDir, "update-ref", "refs/heads/winch/keep", keep]);
  git(["--git-dir", gitDir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/mirror/*"]);

  const second = commitIn(work, "second.txt", "two\n", "second");
  git(["-C", work, "push", "-q", bare, "main"]);
  await syncClone({ gitDir, url: bare, env: GIT_ENV, timeoutMs: 30_000 });

  assert.equal(git(["--git-dir", gitDir, "config", "remote.origin.fetch"]), "+refs/heads/*:refs/remotes/origin/*");
  assert.equal(git(["--git-dir", gitDir, "rev-parse", "refs/remotes/origin/main"]), second);
  assert.equal(git(["--git-dir", gitDir, "rev-parse", "refs/heads/winch/keep"]), keep);
});

test("syncClone replaces a directory without a HEAD marker before cloning", async (t) => {
  const { bare } = makeOrigin(t);
  const gitDir = path.join(path.dirname(bare), "broken-clone.git");
  mkdirSync(gitDir);
  writeFileSync(path.join(gitDir, "junk.txt"), "not a repo\n");

  await syncClone({ gitDir, url: bare, env: GIT_ENV, timeoutMs: 30_000 });

  assert.equal(cloneExists(gitDir), true);
  assert.equal(existsSync(path.join(gitDir, "junk.txt")), false);
});

test("addWorktree creates a new branch from the remote base and reuses existing branches", async (t) => {
  const { work, bare } = makeOrigin(t);
  const root = path.dirname(bare);
  const gitDir = path.join(root, "clone.git");
  await syncClone({ gitDir, url: bare, env: GIT_ENV, timeoutMs: 30_000 });

  const target = path.join(root, "trees", "task-1");
  await addWorktree({ gitDir, target, branch: "winch/task-1", base: "main", timeoutMs: 30_000, env: GIT_ENV });
  assert.equal(existsSync(path.join(target, "README.md")), true);
  assert.equal(git(["-C", target, "rev-parse", "--abbrev-ref", "HEAD"]), "winch/task-1");
  assert.equal(git(["-C", target, "rev-parse", "HEAD"]), git(["-C", work, "rev-parse", "HEAD"]));

  git(["--git-dir", gitDir, "update-ref", "refs/heads/winch/existing", git(["--git-dir", gitDir, "rev-parse", "refs/remotes/origin/main"])]);
  const existing = path.join(root, "trees", "existing");
  await addWorktree({ gitDir, target: existing, branch: "winch/existing", base: "origin/main", timeoutMs: 30_000, env: GIT_ENV });
  assert.equal(git(["-C", existing, "rev-parse", "--abbrev-ref", "HEAD"]), "winch/existing");
  assert.equal(existsSync(path.join(existing, "README.md")), true);
});

test("addWorktree replaces an existing target and its dirty worktree", async (t) => {
  const { bare } = makeOrigin(t);
  const root = path.dirname(bare);
  const gitDir = path.join(root, "clone.git");
  await syncClone({ gitDir, url: bare, env: GIT_ENV, timeoutMs: 30_000 });

  const target = path.join(root, "tree");
  await addWorktree({ gitDir, target, branch: "winch/first", base: "main", timeoutMs: 30_000, env: GIT_ENV });
  writeFileSync(path.join(target, "dirty.txt"), "uncommitted\n");

  await addWorktree({ gitDir, target, branch: "winch/second", base: "main", timeoutMs: 30_000, env: GIT_ENV });
  assert.equal(git(["-C", target, "rev-parse", "--abbrev-ref", "HEAD"]), "winch/second");
  assert.equal(existsSync(path.join(target, "dirty.txt")), false);
  assert.equal(existsSync(path.join(target, "README.md")), true);
});

test("addWorktree fails on a missing base without creating a branch", async (t) => {
  const { bare } = makeOrigin(t);
  const root = path.dirname(bare);
  const gitDir = path.join(root, "clone.git");
  await syncClone({ gitDir, url: bare, env: GIT_ENV, timeoutMs: 30_000 });
  const target = path.join(root, "tree");

  await assert.rejects(() => addWorktree({
    gitDir, target, branch: "winch/missing-base", base: "trunk", timeoutMs: 30_000, env: GIT_ENV,
  }));
  assert.equal(branchExists(gitDir, "winch/missing-base", GIT_ENV, 5000), false);
});
