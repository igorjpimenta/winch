import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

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

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeOrigin(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-maint-origin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  mkdirSync(work, { recursive: true });
  git(["init", "-q", "-b", "main", work]);
  writeFileSync(path.join(work, "README.md"), "hello\n");
  git(["-C", work, "add", "."]);
  git(["-C", work, "commit", "-qm", "init"]);
  const bare = path.join(dir, "origin.git");
  git(["clone", "-q", "--bare", work, bare]);
  git(["-C", bare, "remote", "remove", "origin"]);
  return { bare, work, dir };
}

test("drain and promote are no-ops that keep bound rows", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const bound = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-maint-noop" });

  assert.equal(store.repo.drain(), 0);
  assert.equal(store.repo.promote(), 0);
  assert.equal(store.repo.get(task.id).id, bound.id);
  assert.equal(store.repo.get(task.id).state, "bound");
});

test("drop removes the worktree, its registration, the row and logs the removal", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin.bare });
  const row = await store.repo.checkout({ itemId: task.id });
  const clone = store.repo.getRepo(origin.bare).git_dir;

  const dropped = store.repo.drop(task.id, { at: 8888, actor: "operator" });
  assert.equal(dropped.id, row.id);
  assert.equal(store.repo.get(task.id), null);
  assert.equal(existsSync(row.path), false);
  const others = git(["--git-dir", clone, "worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => realpathSync(line.slice("worktree ".length)))
    .filter((entry) => entry !== realpathSync(clone));
  assert.deepEqual(others, []);

  assert.ok(store.repo.getRepo(origin.bare), "the shared clone row survives a task drop");
  assert.equal(existsSync(clone), true);
  const event = store.db.prepare("SELECT * FROM item_events WHERE item_id=? AND kind='repo.removed'").get(task.id);
  assert.equal(event.actor, "operator");
  assert.equal(event.note, row.path);
  assert.equal(event.created_at, 8888);
  assert.equal(event.from_status, "ready");
  assert.equal(event.to_status, "ready");
});

test("drop returns null for unbound items and still deletes a row whose directory vanished", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.equal(store.repo.drop(task.id), null);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM item_events WHERE kind='repo.removed'").get().n, 0);

  const bound = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-maint-vanished" });
  const dropped = store.repo.drop(task.id, { at: 9000 });
  assert.equal(dropped.id, bound.id);
  assert.equal(store.repo.get(task.id), null);
  const event = store.db.prepare("SELECT * FROM item_events WHERE item_id=? AND kind='repo.removed'").get(task.id);
  assert.equal(event.actor, "system");
  assert.equal(event.note, bound.path);
  assert.equal(event.created_at, 9000);
});

test("closedActive lists closed checkouts oldest first, filters open ones and honours limit", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const second = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const third = store.task.create({ storyId: story.id, title: "third", status: "ready", assigned: "agent-c", assigneeHarness: "system" });
  const fourth = store.task.create({ storyId: story.id, title: "fourth", status: "ready", assigned: "agent-d", assigneeHarness: "system" });
  const fifth = store.task.create({ storyId: story.id, title: "fifth", status: "ready", assigned: "agent-e", assigneeHarness: "system" });
  const rows = {};
  for (const item of [task, second, third, fourth, fifth]) {
    rows[item.id] = store.repo.bind({ itemId: item.id, remote: "/tmp/winch-maint-closed" });
  }
  const base = Date.now();
  const setState = (id, status, closedAt) => {
    store.db.prepare("UPDATE item_state SET status=?, closed_at=? WHERE item_id=?").run(status, closedAt, id);
  };
  setState(task.id, "done", base - 1000);
  setState(second.id, "cancelled", base - 3000);
  setState(third.id, "done", base + 100_000);
  setState(fourth.id, "in_progress", base - 5000);
  setState(fifth.id, "done", null);

  const closed = store.repo.closedActive();
  assert.deepEqual(closed.map((row) => row.id), [second.id, task.id]);
  assert.equal(closed[0].path, rows[second.id].path);
  assert.equal(closed[1].path, rows[task.id].path);

  const limited = store.repo.closedActive(1);
  assert.deepEqual(limited.map((row) => row.id), [second.id]);
});

test("prune removes only idle repos and respects dryRun", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const idle = store.repo.remoteAdd({ remote: "/tmp/winch-maint-idle" });
  store.repo.bind({ itemId: task.id, remote: "/tmp/winch-maint-active" });
  const gitDir = idle.git_dir;
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");

  const dry = store.repo.prune({ dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.pruned.map((row) => row.id), [idle.id]);
  assert.equal(dry.pruned[0].git_dir, gitDir);
  assert.deepEqual(dry.pruned[0].branches, []);
  assert.deepEqual(dry.kept, []);
  assert.equal(existsSync(gitDir), true);
  assert.ok(store.repo.getRepo(idle.id));

  const actual = store.repo.prune({});
  assert.equal(actual.dryRun, false);
  assert.deepEqual(actual.pruned.map((row) => row.id), [idle.id]);
  assert.equal(existsSync(gitDir), false);
  assert.equal(store.repo.getRepo(idle.id), null);
  assert.ok(store.repo.getRepo(path.resolve("/tmp/winch-maint-active")));
});

test("prune honours the olderThanMs cutoff and deletes everything idle at zero", (t) => {
  const store = makeStore(t);
  // Repo keys are canonical remotes — resolved paths — so expectations use
  // the resolved form; on Windows `/tmp/x` resolves against the cwd drive.
  const oldKey = path.resolve("/tmp/winch-maint-old");
  const newKey = path.resolve("/tmp/winch-maint-new");
  store.repo.remoteAdd({ remote: "/tmp/winch-maint-old", at: 1000 });
  store.repo.remoteAdd({ remote: "/tmp/winch-maint-new", at: 5001 });

  const partial = store.repo.prune({ at: 6000, olderThanMs: 1000 });
  assert.deepEqual(partial.pruned.map((row) => row.id), [oldKey]);
  assert.ok(store.repo.getRepo(newKey));

  const rest = store.repo.prune({ at: 9000, olderThanMs: 0 });
  assert.deepEqual(rest.pruned.map((row) => row.id), [newKey]);
});

test("prune keeps clones holding unpushed winch branches unless forced", (t) => {
  const store = makeStore(t);
  const origin = makeOrigin(t);
  const remote = store.repo.remoteAdd({ remote: origin.bare });
  git(["clone", "-q", "--bare", origin.bare, remote.git_dir]);
  writeFileSync(path.join(origin.work, "wip.txt"), "unpushed\n");
  git(["-C", origin.work, "add", "."]);
  git(["-C", origin.work, "commit", "-qm", "wip"]);
  git(["-C", origin.work, "push", "-q", remote.git_dir, "HEAD:refs/heads/winch/wip"]);

  const kept = store.repo.prune({});
  assert.deepEqual(kept.pruned, []);
  assert.deepEqual(kept.kept, [{ id: origin.bare, reason: "unpushed", branches: ["winch/wip"] }]);
  assert.ok(store.repo.getRepo(origin.bare));
  assert.equal(existsSync(remote.git_dir), true);

  const dryForced = store.repo.prune({ dryRun: true, force: true });
  assert.deepEqual(dryForced.pruned.map((row) => row.id), [origin.bare]);
  assert.deepEqual(dryForced.pruned[0].branches, ["winch/wip"]);
  assert.ok(store.repo.getRepo(origin.bare));
  assert.equal(existsSync(remote.git_dir), true);

  const forced = store.repo.prune({ force: true });
  assert.deepEqual(forced.pruned.map((row) => row.id), [origin.bare]);
  assert.deepEqual(forced.kept, []);
  assert.equal(store.repo.getRepo(origin.bare), null);
  assert.equal(existsSync(remote.git_dir), false);
});
