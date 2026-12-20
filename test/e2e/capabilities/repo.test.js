// Real git, real CLI processes, a throwaway store per test. Both roots default
// under the temp store's directory, so nothing here touches ~/.winch.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../src/store/index.js";
import { cleanupClosedLayers } from "../../../src/capabilities/index.js";
import { repoSlug } from "../../../src/capabilities/repo/remote.js";
import { gitEnv } from "../../../src/capabilities/repo/git.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const BIN = path.join(ROOT, "bin", "winch.js");
const NODE = process.execPath;

// The machine's git config must not decide how these tests behave: a
// credential helper or an insteadOf rule would change what git does.
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "winch-e2e",
  GIT_AUTHOR_EMAIL: "winch@e2e.invalid",
  GIT_COMMITTER_NAME: "winch-e2e",
  GIT_COMMITTER_EMAIL: "winch@e2e.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "/usr/bin/false",
};

function git(args, { cwd } = {}) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// A scratch HOME keeps the loader away from the operator's real manifest:
// os.homedir() follows $HOME on POSIX, and a real ~/.winch/plugins.json would
// pin an installed plugin whose version need not match the core under test.
function testHomeEnv(dbPath) {
  const home = path.join(path.dirname(dbPath), "home");
  mkdirSync(home, { recursive: true });
  return { ...GIT_ENV, HOME: home, WINCH_DB: dbPath };
}

function run(dbPath, args) {
  const r = spawnSync(NODE, [BIN, ...args], { encoding: "utf8", env: testHomeEnv(dbPath) });
  return { code: r.status ?? 1, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

function ok(dbPath, args) {
  const r = run(dbPath, args);
  assert.equal(r.code, 0, `${args.join(" ")} exited ${r.code}\nstderr: ${r.stderr}`);
  return r.stdout ? JSON.parse(r.stdout) : null;
}

// `capability repo show` is the capability read: the envelope names the capability, the
// repo fields are under `data`.
function show(dbPath, itemId) {
  return ok(dbPath, ["capability", "repo", "show", "--item", itemId]).data;
}

// A command that reports a per-item failure exits 1 with its JSON on stdout.
function partial(dbPath, args) {
  const r = run(dbPath, args);
  assert.equal(r.code, 1, `${args.join(" ")} exited ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  return r.stdout ? JSON.parse(r.stdout) : null;
}

function refused(dbPath, args, code = 1) {
  const r = run(dbPath, args);
  assert.equal(r.code, code, `${args.join(" ")} should exit ${code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  return r.stderr;
}

function cliAsync(dbPath, args) {
  return new Promise((resolve) => {
    const child = spawn(NODE, [BIN, ...args], { env: testHomeEnv(dbPath) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

function setup(t, { tasks = 1 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-repo-e2e-"));
  const dbPath = path.join(dir, "store.sqlite");
  const store = createStore({ dbPath });
  t.after(() => {
    try { store.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const epic = store.epic.create({ title: "epic" });
  const story = store.story.create({ epicId: epic.id, title: "story", status: "in_progress" });
  const made = [];
  for (let i = 0; i < tasks; i++) {
    made.push(store.task.create({
      storyId: story.id, title: `task ${i + 1}`, status: "ready",
      assigned: "agent-a", assigneeHarness: "system",
    }));
  }
  return { dir, dbPath, store, epic, story, tasks: made, task: made[0] };
}

// A repository that never learned a remote: `capability repo check` and adoption both read
// the source's remotes, so the default fixture must have none.
function seedOrigin(t, { branch = "main", commits = 1, label = "origin" } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-e2e-remote-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  mkdirSync(work, { recursive: true });
  git(["init", "-q", "-b", branch, work]);
  for (let i = 0; i < commits; i++) writeFileSync(path.join(work, `file-${i}.txt`), `content ${i}\n`);
  if (commits > 0) {
    git(["add", "."], { cwd: work });
    git(["commit", "-qm", "init"], { cwd: work });
  }
  const bare = path.join(dir, `${label}.git`);
  git(["clone", "-q", "--bare", work, bare]);
  git(["--git-dir", bare, "remote", "remove", "origin"]);
  return { dir, work, bare };
}

// `git worktree list --porcelain` includes the bare clone itself, and macOS
// resolves the temp path through /private, so linked paths go through
// realpath. The bare entry is skipped structurally (the main worktree is
// always the first block), not by path comparison. Every path goes through
// realpathSync.native, not the default: on Windows the default keeps the
// 8.3 form of the input (RUNNER~1) while git records the long form
// (runneradmin), so the same directory would never compare equal.
function worktreePaths(gitDir) {
  return git(["--git-dir", gitDir, "worktree", "list", "--porcelain"])
    .split("\n\n").slice(1)
    .map((block) => block.split("\n")[0])
    .filter((line) => line.startsWith("worktree "))
    .map((line) => realpathSync.native(line.slice("worktree ".length)));
}

function cloneDirFor(dbPath, key) {
  return path.join(path.dirname(dbPath), "repos", `${repoSlug(key)}.git`);
}

function closing(store, itemId) {
  store.task.update(itemId, { status: "done" });
  return cleanupClosedLayers(store);
}

test("bind writes no clone and checkout lands a worktree on the task's own branch", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);

  const bound = ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  assert.equal(bound.state, "bound");
  assert.equal(bound.base, "main");
  assert.equal(bound.branch, `winch/${task.id}`);
  assert.equal(existsSync(bound.path), false, "bind is a local write");
  assert.equal(existsSync(cloneDirFor(dbPath, bound.repo_id)), false, "no clone before checkout");

  const out = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.failed, 0);

  const row = show(dbPath, task.id);
  assert.equal(row.state, "ready");
  assert.equal(row.exists, true);
  assert.equal(row.base, "main");
  assert.equal(git(["-C", row.path, "rev-parse", "--abbrev-ref", "HEAD"]), `winch/${task.id}`);
  assert.equal(readFileSync(path.join(row.path, "file-0.txt"), "utf8"), "content 0\n");
  assert.equal(existsSync(path.join(cloneDirFor(dbPath, row.key), "HEAD")), true);
});

test("two tasks on one remote share one clone and get separate worktrees", (t) => {
  const { dbPath, tasks } = setup(t, { tasks: 2 });
  const origin = seedOrigin(t);

  for (const task of tasks) {
    ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
    const out = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
    assert.equal(out.failed, 0);
  }

  const rows = ok(dbPath, ["capability", "repo", "list"]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].key, rows[1].key, "one remote, one identity");
  assert.notEqual(rows[0].path, rows[1].path);
  const [remote] = ok(dbPath, ["capability", "repo", "remote", "list"]);
  assert.equal(remote.checkouts, 2);
  assert.equal(existsSync(cloneDirFor(dbPath, remote.id)), true);
  const registered = worktreePaths(cloneDirFor(dbPath, remote.id));
  assert.equal(registered.length, 2, `worktrees: ${JSON.stringify(registered)}`);
});

test("a story binds and checks out every task under it", (t) => {
  const { dbPath, story, tasks } = setup(t, { tasks: 3 });
  const origin = seedOrigin(t);

  const bound = ok(dbPath, ["capability", "repo", "bind", "--story", story.id, "--remote", origin.bare]);
  assert.equal(bound.count, 3);
  assert.deepEqual(bound.bound.map((row) => row.branch).sort(), tasks.map((task) => `winch/${task.id}`).sort());

  const out = ok(dbPath, ["capability", "repo", "checkout", "--story", story.id]);
  assert.equal(out.count, 3);
  assert.equal(out.failed, 0);
  const rows = ok(dbPath, ["capability", "repo", "list", "--story", story.id]);
  assert.deepEqual(rows.map((row) => row.state), ["ready", "ready", "ready"]);
});

test("bind refuses anything that is not a task, and an unknown item", (t) => {
  const { dbPath, story, task } = setup(t);
  const origin = seedOrigin(t);

  assert.match(refused(dbPath, ["capability", "repo", "bind", "--item", story.id, "--remote", origin.bare]),
    /only tasks bind a repo, not a story/);
  assert.match(refused(dbPath, ["capability", "repo", "bind", "--item", "ITM-nope", "--remote", origin.bare]),
    /item not found/);
  assert.match(refused(dbPath, ["capability", "repo", "bind", "--epic", "ITM-nope2", "--remote", origin.bare]),
    /item not found/);
  assert.equal(show(dbPath, task.id).key, null);
});

test("a bad remote or branch is refused before git sees it", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);

  assert.match(refused(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", "/tmp/a b"]), /invalid remote/);
  assert.match(refused(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote=--upload-pack=x"]), /invalid remote/);
  assert.match(refused(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare, "--base", "a..b"]), /invalid base branch/);
  assert.match(refused(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare, "--branch", "x/"]), /invalid branch/);
  assert.equal(show(dbPath, task.id).key, null, "a refused bind writes nothing");
});

test("with the capability off a bind is refused and the existing binding stays readable", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);

  ok(dbPath, ["capability", "set", "repo", "--disabled"]);
  assert.match(refused(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]), /capability is off/);
  assert.match(partial(dbPath, ["capability", "repo", "checkout", "--item", task.id]).results[0].error, /capability is off/);
  assert.equal(show(dbPath, task.id).state, "bound", "the row is not deleted by a toggle");
});

test("check resolves the base without cloning, and reports a base the remote lacks", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);

  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare, "--base", "trunk"]);
  const missing = partial(dbPath, ["capability", "repo", "check", "--item", task.id]);
  assert.equal(missing.failed, 1);
  assert.match(missing.results[0].error, /base branch not found: trunk/);
  assert.equal(existsSync(cloneDirFor(dbPath, missing.results[0].remote)), false);

  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare, "--base", "main"]);
  const found = ok(dbPath, ["capability", "repo", "check", "--item", task.id]);
  assert.equal(found.failed, 0);
  assert.equal(found.results[0].ok, true);
  assert.equal(found.results[0].base, "main");
  assert.equal(existsSync(path.join(path.dirname(dbPath), "repos")), false, "a check never clones");
});

test("an unreachable remote is a state with a sentence, not a hang", (t) => {
  const { dbPath, task } = setup(t);
  const missing = path.join(tmpdir(), `winch-e2e-missing-${process.pid}-${Date.now()}`);

  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", missing]);
  const out = partial(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.results[0].ok, false);
  assert.match(out.results[0].error, /does not exist|not a git repository|does not appear to be|not found/i);

  const row = show(dbPath, task.id);
  assert.equal(row.state, "failed");
  assert.equal(row.exists, false);
  const [remote] = ok(dbPath, ["capability", "repo", "remote", "list"]);
  assert.equal(remote.state, "failed");
  assert.match(row.error, /does not exist|not a git repository|does not appear to be|not found/i, "the read carries the sentence");
});

test("a directory that is not a repository is a sentence, and git never waits for a prompt", (t) => {
  const { dbPath, task } = setup(t);
  const notRepo = mkdtempSync(path.join(tmpdir(), "winch-e2e-notrepo-"));
  t.after(() => rmSync(notRepo, { recursive: true, force: true }));
  writeFileSync(path.join(notRepo, "README.md"), "not a repository\n");

  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", notRepo]);
  const out = partial(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.results[0].ok, false);
  assert.match(out.results[0].error, /not a git repository|does not exist|does not appear to be/i);
  assert.equal(show(dbPath, task.id).state, "failed");
  // The one thing between an agent and a blocked turn is that every git call
  // starts with prompts disabled.
  assert.equal(gitEnv().GIT_TERMINAL_PROMPT, "0");
});

test("an empty remote fails cleanly, then succeeds once the base branch exists", (t) => {
  const { dbPath, task } = setup(t);
  const dir = mkdtempSync(path.join(tmpdir(), "winch-e2e-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = path.join(dir, "empty.git");
  git(["init", "--bare", "-q", "-b", "main", bare]);

  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", bare]);
  const failed = partial(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(failed.results[0].ok, false);
  assert.match(failed.results[0].error, /origin\/main|invalid reference|not a valid object/i);
  const afterFailure = show(dbPath, task.id);
  assert.equal(afterFailure.state, "failed");
  assert.equal(afterFailure.exists, false);

  // The same remote, now with a commit: the next attempt converges.
  const work = path.join(dir, "work");
  mkdirSync(work, { recursive: true });
  git(["init", "-q", "-b", "main", work]);
  writeFileSync(path.join(work, "README.md"), "late\n");
  git(["add", "."], { cwd: work });
  git(["commit", "-qm", "init"], { cwd: work });
  git(["-C", work, "push", "-q", bare, "main"]);

  const out = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.failed, 0);
  const row = show(dbPath, task.id);
  assert.equal(row.state, "ready");
  assert.equal(readFileSync(path.join(row.path, "README.md"), "utf8"), "late\n");
});

test("a base branch that does not exist yet fails, and appears when it is pushed", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);

  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare, "--base", "trunk"]);
  const failed = partial(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(failed.results[0].ok, false);
  assert.match(failed.results[0].error, /origin\/trunk|invalid reference/i);

  git(["-C", origin.work, "push", "-q", origin.bare, "main:trunk"]);
  const out = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.failed, 0);
  assert.equal(show(dbPath, task.id).base, "trunk");
});

test("checking out an unchanged tree twice leaves it alone", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  const first = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);

  const tree = first.results[0].path;
  const before = git(["-C", tree, "rev-parse", "HEAD"]);
  const key = show(dbPath, task.id).key;

  const second = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(second.failed, 0);
  assert.equal(second.results[0].path, tree);
  assert.equal(git(["-C", tree, "rev-parse", "HEAD"]), before);
  assert.equal(git(["-C", tree, "status", "--porcelain"]), "");
  assert.equal(git(["--git-dir", cloneDirFor(dbPath, key), "worktree", "list", "--porcelain"])
    .split("\n").filter((line) => line.startsWith("worktree ")).length, 2, "one registration, plus the bare clone");
});

test("an uncommitted change refuses checkout, and --force discards it", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  const { results } = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  const tree = results[0].path;

  writeFileSync(path.join(tree, "file-0.txt"), "dirty\n");
  assert.match(partial(dbPath, ["capability", "repo", "checkout", "--item", task.id]).results[0].error, /uncommitted changes/);
  assert.equal(readFileSync(path.join(tree, "file-0.txt"), "utf8"), "dirty\n", "a refusal touches nothing");

  const forced = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id, "--force"]);
  assert.equal(forced.failed, 0);
  assert.equal(readFileSync(path.join(tree, "file-0.txt"), "utf8"), "content 0\n");
});

test("a worktree deleted out of band is rebuilt from the clone", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  const { results } = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  const tree = results[0].path;
  const clone = cloneDirFor(dbPath, show(dbPath, task.id).key);

  rmSync(tree, { recursive: true, force: true });
  assert.equal(ok(dbPath, ["capability", "repo", "list"])[0].exists, false);

  const out = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.failed, 0);
  assert.equal(readFileSync(path.join(tree, "file-0.txt"), "utf8"), "content 0\n");
  const afterRebuild = worktreePaths(clone);
  assert.deepEqual(afterRebuild, [realpathSync.native(tree)], `no stale registration: ${JSON.stringify(afterRebuild)}`);
});

test("a shared clone deleted out of band is re-cloned before the tree is rebuilt", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  const { results } = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  const tree = results[0].path;
  const key = show(dbPath, task.id).key;

  rmSync(cloneDirFor(dbPath, key), { recursive: true, force: true });
  assert.equal(ok(dbPath, ["capability", "repo", "remote", "list"])[0].exists, false);

  const out = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.failed, 0);
  assert.equal(ok(dbPath, ["capability", "repo", "remote", "list"])[0].exists, true);
  assert.equal(readFileSync(path.join(tree, "file-0.txt"), "utf8"), "content 0\n");
  assert.equal(git(["-C", tree, "status", "--porcelain"]), "", "the rebuilt tree is a real checkout");
});

test("a directory where the worktree belongs is replaced, not merged", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);
  const bound = ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  mkdirSync(bound.path, { recursive: true });
  writeFileSync(path.join(bound.path, "junk.txt"), "junk\n");

  const out = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.failed, 0);
  assert.equal(existsSync(path.join(bound.path, "junk.txt")), false);
  assert.equal(readFileSync(path.join(bound.path, "file-0.txt"), "utf8"), "content 0\n");
});

test("a file URL names the same repository as its path", (t) => {
  const { dbPath, task } = setup(t);
  const origin = seedOrigin(t);
  const byUrl = ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", `file://${origin.bare}`]);
  const byPath = ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  assert.equal(byUrl.repo_id, byPath.repo_id);
  assert.equal(byUrl.repo_id, origin.bare);

  const out = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.failed, 0);
  assert.equal(show(dbPath, task.id).state, "ready");
  assert.match(refused(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", "file://host/x"]), /must be an absolute path/);
});

test("a fetch advances origin and leaves every task branch alone", (t) => {
  const { dbPath, tasks } = setup(t, { tasks: 2 });
  const origin = seedOrigin(t);
  for (const task of tasks) {
    ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
    assert.equal(ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]).failed, 0);
  }
  const key = show(dbPath, tasks[0].id).key;
  const clone = cloneDirFor(dbPath, key);
  const before = git(["--git-dir", clone, "rev-parse", "origin/main"]);

  writeFileSync(path.join(origin.work, "file-1.txt"), "content 1\n");
  git(["add", "."], { cwd: origin.work });
  git(["commit", "-qm", "second"], { cwd: origin.work });
  const pushed = git(["-C", origin.work, "rev-parse", "HEAD"]);
  git(["-C", origin.work, "push", "-q", origin.bare, "main"]);

  assert.equal(ok(dbPath, ["capability", "repo", "checkout", "--item", tasks[0].id]).failed, 0);
  assert.notEqual(git(["--git-dir", clone, "rev-parse", "origin/main"]), before);
  assert.equal(git(["--git-dir", clone, "rev-parse", "origin/main"]), pushed);
  assert.equal(git(["--git-dir", clone, "rev-parse", `refs/heads/winch/${tasks[1].id}`]).length, 40,
    "a fetch with --prune must not delete another task's head");
});

test("a path remote whose source learned an origin is adopted without moving the tree", (t) => {
  const { dbPath, store, task } = setup(t);
  const source = seedOrigin(t, { label: "source" });
  const origin = seedOrigin(t, { label: "adopted" });

  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", source.work]);
  const first = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(first.failed, 0);
  const tree = first.results[0].path;
  writeFileSync(path.join(tree, "unpushed.txt"), "work\n");
  git(["add", "."], { cwd: tree });
  git(["commit", "-qm", "unpushed"], { cwd: tree });
  const head = git(["-C", tree, "rev-parse", "HEAD"]);

  git(["-C", source.work, "remote", "add", "origin", origin.bare]);
  const [listed] = ok(dbPath, ["capability", "repo", "remote", "list"]);
  assert.equal(listed.adoptable, true);
  assert.equal(show(dbPath, task.id).key, source.work, "a read never adopts");

  assert.equal(ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]).failed, 0);
  const row = show(dbPath, task.id);
  assert.equal(row.key, origin.bare);
  assert.equal(row.path, tree, "the worktree does not move");
  assert.equal(git(["-C", tree, "rev-parse", "HEAD"]), head, "the unpushed commit survives");
  const [moved] = ok(dbPath, ["capability", "repo", "remote", "list"]);
  assert.equal(moved.id, origin.bare);
  assert.equal(git(["--git-dir", moved.git_dir, "rev-parse", `refs/heads/winch/${task.id}`]), head);
  assert.equal(ok(dbPath, ["capability", "repo", "list"]).length, 1, "the read still finds the moved row");
  const adopted = store.db.prepare("SELECT kind, note FROM item_events WHERE item_id=? AND kind='repo.adopted'").all(task.id);
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0].note, `${source.work} -> ${origin.bare}`);
});

test("closing a task removes its worktree and its registration and keeps the clone", (t) => {
  const { dbPath, store, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  const { results } = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  const tree = results[0].path;
  const key = show(dbPath, task.id).key;
  const clone = cloneDirFor(dbPath, key);

  const removed = closing(store, task.id);
  assert.deepEqual(removed.map((row) => row.capability).sort(), ["repo", "workspace"],
    "the worktree row goes before the directory it hangs off");
  assert.equal(existsSync(tree), false);
  assert.equal(store.repo.get(task.id), null);
  assert.equal(existsSync(path.join(clone, "HEAD")), true, "the clone outlives its tasks");
  assert.equal(git(["--git-dir", clone, "worktree", "list", "--porcelain"]).includes(tree), false,
    "the clone holds no registration for a removed tree");
  assert.equal(show(dbPath, task.id).state, null);
});

test("a closed task whose tree is already gone releases cleanly", (t) => {
  const { dbPath, store, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  const { results } = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  const key = show(dbPath, task.id).key;
  rmSync(results[0].path, { recursive: true, force: true });

  assert.equal(closing(store, task.id).some((row) => row.capability === "repo"), true);
  assert.equal(store.repo.get(task.id), null);
  assert.equal(existsSync(path.join(cloneDirFor(dbPath, key), "HEAD")), true, "the clone is untouched");
});

test("prune reports before it deletes, then removes the clone no task points at", (t) => {
  const { dbPath, store, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  const key = show(dbPath, task.id).key;
  const clone = cloneDirFor(dbPath, key);

  assert.deepEqual(ok(dbPath, ["capability", "repo", "prune"]), { pruned: [], kept: [], dryRun: false },
    "a live checkout keeps its clone");

  closing(store, task.id);
  const dry = ok(dbPath, ["capability", "repo", "prune", "--dry-run"]);
  assert.deepEqual(dry.pruned.map((row) => row.id), [key]);
  assert.equal(dry.dryRun, true);
  assert.equal(existsSync(clone), true, "a dry run deletes nothing");

  const actual = ok(dbPath, ["capability", "repo", "prune"]);
  assert.deepEqual(actual.pruned.map((row) => row.id), [key]);
  assert.equal(existsSync(clone), false);
  assert.deepEqual(ok(dbPath, ["capability", "repo", "remote", "list"]), []);
  assert.deepEqual(ok(dbPath, ["capability", "repo", "prune"]), { pruned: [], kept: [], dryRun: false }, "prune is idempotent");
});

test("prune keeps a clone holding an unpushed branch, and --force is the only way past it", (t) => {
  const { dbPath, store, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  const { results } = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  writeFileSync(path.join(results[0].path, "work.txt"), "only here\n");
  git(["add", "."], { cwd: results[0].path });
  git(["commit", "-qm", "unpushed"], { cwd: results[0].path });
  const key = show(dbPath, task.id).key;

  closing(store, task.id);
  const kept = ok(dbPath, ["capability", "repo", "prune"]);
  assert.equal(kept.pruned.length, 0);
  assert.deepEqual(kept.kept.map((row) => row.id), [key]);
  assert.deepEqual(kept.kept[0].branches, [`winch/${task.id}`]);
  assert.equal(existsSync(cloneDirFor(dbPath, key)), true);

  const forced = ok(dbPath, ["capability", "repo", "prune", "--force"]);
  assert.deepEqual(forced.pruned.map((row) => row.id), [key]);
  assert.equal(existsSync(cloneDirFor(dbPath, key)), false);
});

test("an age filter leaves a fresh clone alone", (t) => {
  const { dbPath, store, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  const key = show(dbPath, task.id).key;
  closing(store, task.id);

  assert.deepEqual(ok(dbPath, ["capability", "repo", "prune", "--older-than-ms", "3600000"]), { pruned: [], kept: [], dryRun: false });
  assert.equal(existsSync(cloneDirFor(dbPath, key)), true);
});

test("prune still clears the row when the clone was deleted by hand", (t) => {
  const { dbPath, store, task } = setup(t);
  const origin = seedOrigin(t);
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  const key = show(dbPath, task.id).key;
  rmSync(cloneDirFor(dbPath, key), { recursive: true, force: true });

  closing(store, task.id);
  assert.deepEqual(ok(dbPath, ["capability", "repo", "prune"]).pruned.map((row) => row.id), [key]);
  assert.deepEqual(ok(dbPath, ["capability", "repo", "remote", "list"]), []);
});

test("two checkouts against one warm clone both succeed", async (t) => {
  const { dbPath, tasks } = setup(t, { tasks: 2 });
  const origin = seedOrigin(t);
  for (const task of tasks) ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare]);
  assert.equal(ok(dbPath, ["capability", "repo", "checkout", "--item", tasks[0].id]).failed, 0);

  const [a, b] = await Promise.all(tasks.map((task) => cliAsync(dbPath, ["capability", "repo", "checkout", "--item", task.id])));
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  const rows = ok(dbPath, ["capability", "repo", "list"]);
  assert.deepEqual(rows.map((row) => row.state).sort(), ["ready", "ready"]);
  const [remote] = ok(dbPath, ["capability", "repo", "remote", "list"]);
  assert.equal(remote.checkouts, 2);
  const registered = worktreePaths(cloneDirFor(dbPath, remote.id));
  assert.equal(registered.length, 2, `worktrees: ${JSON.stringify(registered)}`);
});

test("the read surface reports disk truth and never echoes a credential", (t) => {
  const { dbPath, tasks } = setup(t, { tasks: 2 });
  const origin = seedOrigin(t);
  const secret = "https://user:s3cr3t@example.com/acme/site.git";

  const added = ok(dbPath, ["capability", "repo", "remote", "add", "--remote", secret]);
  assert.equal(added.id, "example.com/acme/site");
  assert.equal(JSON.stringify(added).includes("s3cr3t"), false, "remote add must not print the token");

  ok(dbPath, ["capability", "repo", "bind", "--item", tasks[0].id, "--remote", secret]);
  const shown = show(dbPath, tasks[0].id);
  assert.equal(JSON.stringify(shown).includes("s3cr3t"), false);
  assert.equal(shown.remote, "https://example.com/acme/site.git");

  // Disk truth: a dirty tree is reported dirty, an absent one as not there.
  ok(dbPath, ["capability", "repo", "bind", "--item", tasks[1].id, "--remote", origin.bare]);
  const { results } = ok(dbPath, ["capability", "repo", "checkout", "--item", tasks[1].id]);
  writeFileSync(path.join(results[0].path, "file-0.txt"), "dirty\n");
  const rows = ok(dbPath, ["capability", "repo", "list"]);
  const row = rows.find((r) => r.item_id === tasks[1].id);
  assert.equal(row.exists, true);
  assert.equal(row.dirty, true);
  assert.equal(rows.find((r) => r.item_id === tasks[0].id).exists, false, "bound is not checked out");
  assert.deepEqual(ok(dbPath, ["capability", "repo", "list", "--remote", origin.bare]).map((r) => r.item_id), [tasks[1].id]);
});

test("an explicit --branch is one branch shared by every task bound to it", (t) => {
  const { dbPath, tasks } = setup(t, { tasks: 2 });
  const origin = seedOrigin(t);
  for (const task of tasks) {
    ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", origin.bare, "--branch", "shared"]);
  }
  assert.equal(ok(dbPath, ["capability", "repo", "checkout", "--item", tasks[0].id]).failed, 0);
  assert.equal(ok(dbPath, ["capability", "repo", "checkout", "--item", tasks[1].id]).failed, 0,
    "the default winch/<item> branch never meets another task; an explicit one is shared on purpose");

  const rows = ok(dbPath, ["capability", "repo", "list"]);
  assert.deepEqual([...new Set(rows.map((row) => row.branch))], ["shared"]);
  for (const row of rows) assert.equal(git(["-C", row.path, "rev-parse", "--abbrev-ref", "HEAD"]), "shared");
  // The consequence is the point: a commit in one tree is on the other's branch.
  writeFileSync(path.join(rows[0].path, "shared.txt"), "one branch\n");
  git(["add", "."], { cwd: rows[0].path });
  git(["commit", "-qm", "shared"], { cwd: rows[0].path });
  assert.equal(git(["-C", rows[1].path, "rev-parse", "shared"]), git(["-C", rows[0].path, "rev-parse", "HEAD"]));
});

test("rebinding to another remote releases the old registration and moves the tree", (t) => {
  const { dbPath, task } = setup(t);
  const first = seedOrigin(t, { label: "first" });
  const second = seedOrigin(t, { label: "second" });
  ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", first.bare]);
  const { results } = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  const oldTree = results[0].path;
  const oldKey = show(dbPath, task.id).key;

  const moved = ok(dbPath, ["capability", "repo", "bind", "--item", task.id, "--remote", second.bare]);
  assert.equal(moved.state, "bound");
  assert.notEqual(moved.repo_id, oldKey);
  assert.equal(existsSync(oldTree), false, "the old tree is gone");
  assert.equal(git(["--git-dir", cloneDirFor(dbPath, oldKey), "worktree", "list", "--porcelain"]).includes(oldTree), false);

  const out = ok(dbPath, ["capability", "repo", "checkout", "--item", task.id]);
  assert.equal(out.failed, 0);
  assert.equal(readFileSync(path.join(out.results[0].path, "file-0.txt"), "utf8"), "content 0\n");
  assert.equal(existsSync(cloneDirFor(dbPath, second.bare)), true);
});
