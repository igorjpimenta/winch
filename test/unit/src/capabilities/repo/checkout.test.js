import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const dir = mkdtempSync(path.join(tmpdir(), "winch-checkout-origin-"));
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

function commitIn(work, file, content, message) {
  writeFileSync(path.join(work, file), content);
  git(["-C", work, "add", "."]);
  git(["-C", work, "commit", "-qm", message]);
  return git(["-C", work, "rev-parse", "HEAD"]);
}

function bindOrigin(t, store, task) {
  const origin = makeOrigin(t);
  const bound = store.repo.bind({ itemId: task.id, remote: origin.bare, at: 1000 });
  return { origin, bound };
}

function commitLocalAndPushUpstream(row, origin) {
  writeFileSync(path.join(row.path, "local.txt"), "work\n");
  git(["-C", row.path, "add", "."]);
  git(["-C", row.path, "commit", "-qm", "local work"]);
  const updatedHead = commitIn(origin.work, "upstream.txt", "new\n", "upstream");
  git(["-C", origin.work, "push", "-q", origin.bare, "main"]);
  return updatedHead;
}

test("checkout refuses unbound items and the capability when off", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  await assert.rejects(() => store.repo.checkout({ itemId: task.id }), /nothing bound/);

  store.repo.bind({ itemId: task.id, remote: "/tmp/winch-checkout-off" });
  store.capability.set("repo", { enabled: false });
  await assert.rejects(() => store.repo.checkout({ itemId: task.id }), /capability is off/);
});

test("checkout clones, fetches later updates and leaves a clean tree alone", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const { origin, bound } = bindOrigin(t, store, task);

  const row = await store.repo.checkout({ itemId: task.id, at: 2000 });
  assert.equal(row.state, "ready");
  assert.equal(row.error, null);
  assert.equal(row.updated_at, 2000);
  assert.equal(row.path, bound.path);
  assert.equal(git(["-C", row.path, "rev-parse", "--abbrev-ref", "HEAD"]), `winch/${task.id}`);
  assert.equal(existsSync(path.join(row.path, "README.md")), true);

  const repo = store.repo.getRepo(origin.bare);
  assert.equal(repo.state, "ready");
  assert.equal(repo.error, null);
  assert.equal(repo.last_fetch_at, 2000);
  assert.equal(repo.updated_at, 2000);
  assert.equal(existsSync(path.join(repo.git_dir, "HEAD")), true);

  const updatedHead = commitLocalAndPushUpstream(row, origin);
  const again = await store.repo.checkout({ itemId: task.id, at: 3000 });
  assert.equal(again.state, "ready");
  assert.equal(again.updated_at, 3000);
  assert.equal(store.repo.getRepo(origin.bare).last_fetch_at, 3000);
  assert.equal(git(["--git-dir", repo.git_dir, "rev-parse", "refs/remotes/origin/main"]), updatedHead);
  assert.equal(git(["-C", row.path, "rev-parse", "--abbrev-ref", "HEAD"]), `winch/${task.id}`);
  assert.equal(existsSync(path.join(row.path, "local.txt")), true);
  assert.equal(existsSync(path.join(row.path, "upstream.txt")), false);
});

test("checkout refuses a dirty tree without force and discards it with force", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin.bare });
  const first = await store.repo.checkout({ itemId: task.id });
  writeFileSync(path.join(first.path, "dirty.txt"), "uncommitted\n");

  await assert.rejects(
    () => store.repo.checkout({ itemId: task.id, at: 4000 }),
    /uncommitted changes/,
  );
  assert.equal(store.repo.get(task.id).updated_at, first.updated_at);
  assert.equal(existsSync(path.join(first.path, "dirty.txt")), true);

  const forced = await store.repo.checkout({ itemId: task.id, force: true, at: 5000 });
  assert.equal(forced.state, "ready");
  assert.equal(forced.updated_at, 5000);
  assert.equal(existsSync(path.join(forced.path, "dirty.txt")), false);
  assert.equal(existsSync(path.join(forced.path, "README.md")), true);
});

test("checkout replaces a broken directory without needing force", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  const bound = store.repo.bind({ itemId: task.id, remote: origin.bare });
  mkdirSync(bound.path, { recursive: true });
  writeFileSync(path.join(bound.path, "junk.txt"), "not a git tree\n");

  const row = await store.repo.checkout({ itemId: task.id });
  assert.equal(row.state, "ready");
  assert.equal(existsSync(path.join(row.path, "junk.txt")), false);
  assert.equal(existsSync(path.join(row.path, "README.md")), true);
});

test("a failed clone marks both the checkout and the remote as failed", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const missing = path.join(tmpdir(), `winch-checkout-missing-${process.pid}-${Date.now()}.git`);
  store.repo.bind({ itemId: task.id, remote: missing, at: 1000 });

  const row = await store.repo.checkout({ itemId: task.id, at: 2000 });
  assert.equal(row.state, "failed");
  assert.equal(row.updated_at, 2000);
  assert.ok(row.error.length > 0);
  assert.ok(row.error.length <= 300);
  assert.equal(existsSync(row.path), false);

  const repo = store.repo.getRepo(missing);
  assert.equal(repo.state, "failed");
  assert.equal(repo.error, row.error);
  assert.equal(repo.last_fetch_at, null);
  assert.equal(repo.updated_at, 2000);
});

test("a missing base fails the worktree step but leaves the clone ready", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin.bare, base: "trunk", at: 1000 });

  const row = await store.repo.checkout({ itemId: task.id, at: 2000 });
  assert.equal(row.state, "failed");
  assert.match(row.error, /trunk/);
  assert.equal(row.updated_at, 2000);
  assert.equal(existsSync(row.path), false);

  const repo = store.repo.getRepo(origin.bare);
  assert.equal(repo.state, "ready");
  assert.equal(repo.error, null);
  assert.equal(repo.last_fetch_at, 2000);
  assert.equal(existsSync(path.join(repo.git_dir, "HEAD")), true);
});

test("a dirty tree blocks adoption before the identity moves", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const source = makeOrigin(t);
  const target = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: source.bare });
  const first = await store.repo.checkout({ itemId: task.id });
  git(["-C", source.bare, "remote", "add", "origin", target.bare]);
  writeFileSync(path.join(first.path, "dirty.txt"), "uncommitted\n");

  await assert.rejects(() => store.repo.checkout({ itemId: task.id }), /uncommitted changes/);
  assert.equal(store.repo.get(task.id).repo_id, source.bare);
  assert.ok(store.repo.getRepo(source.bare));
  assert.equal(store.repo.getRepo(target.bare), null);
  assert.equal(existsSync(path.join(first.path, "dirty.txt")), true);

  rmSync(path.join(first.path, "dirty.txt"));
  const adopted = await store.repo.checkout({ itemId: task.id });
  assert.equal(adopted.state, "ready");
  assert.equal(adopted.repo_id, target.bare);
  assert.equal(adopted.path, first.path);
  assert.equal(store.repo.getRepo(source.bare), null);
  assert.ok(store.repo.getRepo(target.bare));
});

test("checkoutScope reports one failed item while the others still become ready", async (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const second = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin.bare });
  store.repo.bind({ itemId: second.id, remote: origin.bare });
  const firstRow = await store.repo.checkout({ itemId: task.id });
  await store.repo.checkout({ itemId: second.id });
  writeFileSync(path.join(firstRow.path, "dirty.txt"), "uncommitted\n");

  const mixed = await store.repo.checkoutScope({ storyId: story.id, at: 6000 });
  assert.equal(mixed.count, 2);
  assert.equal(mixed.failed, 1);
  const failed = mixed.results.find((row) => row.item_id === task.id);
  const passed = mixed.results.find((row) => row.item_id === second.id);
  assert.equal(failed.ok, false);
  assert.equal(failed.state, null);
  assert.equal(failed.path, firstRow.path);
  assert.match(failed.error, /uncommitted changes/);
  assert.equal(passed.ok, true);
  assert.equal(passed.state, "ready");
  assert.equal(passed.error, null);
  assert.equal(store.repo.get(second.id).updated_at, 6000);

  const forced = await store.repo.checkoutScope({ storyId: story.id, force: true, at: 7000 });
  assert.equal(forced.failed, 0);
  assert.equal(forced.results.every((row) => row.ok && row.state === "ready"), true);
  assert.equal(existsSync(path.join(firstRow.path, "dirty.txt")), false);
});

test("checkoutScope catches unbound items as per-item failures", async (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const unbound = store.task.create({ storyId: story.id, title: "unbound", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin.bare });

  const result = await store.repo.checkoutScope({ storyId: story.id });
  assert.equal(result.count, 2);
  assert.equal(result.failed, 1);
  const missing = result.results.find((row) => row.item_id === unbound.id);
  assert.equal(missing.ok, false);
  assert.equal(missing.state, null);
  assert.equal(missing.path, null);
  assert.match(missing.error, /nothing bound/);
  assert.equal(result.results.find((row) => row.item_id === task.id).ok, true);
});

test("probe checks the base without cloning and strips an origin/ prefix", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);

  assert.throws(() => store.repo.probe({ itemId: task.id }), /nothing bound/);

  store.repo.bind({ itemId: task.id, remote: origin.bare });
  const ok = store.repo.probe({ itemId: task.id, timeoutMs: 10_000 });
  assert.deepEqual(ok, { item_id: task.id, remote: origin.bare, base: "main", ok: true, error: null });
  assert.equal(existsSync(store.repo.getRepo(origin.bare).git_dir), false);

  store.repo.bind({ itemId: task.id, remote: origin.bare, base: "origin/main" });
  const prefixed = store.repo.probe({ itemId: task.id });
  assert.equal(prefixed.ok, true);
  assert.equal(prefixed.base, "main");

  store.repo.bind({ itemId: task.id, remote: origin.bare, base: "trunk" });
  const bad = store.repo.probe({ itemId: task.id });
  assert.equal(bad.ok, false);
  assert.equal(bad.base, "trunk");
  assert.ok(bad.error.length > 0);
  assert.equal(existsSync(store.repo.getRepo(origin.bare).git_dir), false);
});

test("checkScope maps probe results across a story and counts failures", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const second = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin.bare });
  store.repo.bind({ itemId: second.id, remote: origin.bare, base: "trunk" });

  const scoped = store.repo.checkScope({ storyId: story.id, timeoutMs: 10_000 });
  assert.equal(scoped.count, 2);
  assert.equal(scoped.failed, 1);
  assert.equal(scoped.results.find((row) => row.item_id === task.id).ok, true);
  assert.equal(scoped.results.find((row) => row.item_id === second.id).ok, false);
  assert.equal(existsSync(store.repo.getRepo(origin.bare).git_dir), false);

  const single = store.repo.checkScope({ itemId: task.id });
  assert.equal(single.count, 1);
  assert.equal(single.failed, 0);
});
