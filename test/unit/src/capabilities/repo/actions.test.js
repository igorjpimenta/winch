import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { actions } from "../../../../../src/capabilities/repo/actions.js";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "winch-test",
  GIT_AUTHOR_EMAIL: "winch@test.invalid",
  GIT_COMMITTER_NAME: "winch-test",
  GIT_COMMITTER_EMAIL: "winch@test.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

function git(args, opts = {}) {
  return execFileSync("git", args, { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"], ...opts });
}

function makeOrigin(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-actions-origin-"));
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
  return bare;
}

test("read returns the capability envelope and refuses unknown items", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const read = actions.read({ store, itemId: task.id, args: {} });
  assert.equal(read.name, "repo");
  assert.equal(read.itemId, task.id);
  assert.equal(read.data.exists, false);
  assert.throws(() => actions.read({ store, itemId: "ITM-missing", args: {} }), /repo: not found: ITM-missing/);
});

test("list defaults to the context item and lets explicit filters win", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  store.repo.bind({ itemId: task.id, remote: "/tmp/winch-one" });
  store.repo.bind({ itemId: other.id, remote: "/tmp/winch-two" });

  const own = actions.list({ store, itemId: task.id, args: {} });
  assert.deepEqual(own.map((row) => row.item_id), [task.id]);

  const all = actions.list({ store, itemId: undefined, args: {} });
  assert.deepEqual(all.map((row) => row.item_id), [task.id, other.id].sort());

  const storyRows = actions.list({ store, itemId: undefined, args: { storyId: story.id } });
  assert.equal(storyRows.length, 2);
  assert.equal(actions.list({ store, itemId: task.id, args: { itemId: other.id } })[0].item_id, other.id);
});

test("bind refuses unregistered remotes and wraps the bound row", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);

  assert.throws(
    () => actions.bind({ store, itemId: task.id, args: { remote: origin } }),
    /is not a registered remote/,
  );
  store.repo.remoteAdd({ remote: origin });
  store.repo.remoteAdd({ remote: "https://git:secret@github.com/Acme/Site.git" });
  assert.throws(
    () => actions.bind({ store, itemId: task.id, args: { remote: "https://github.com/Acme/Site.git" } }),
    /not a registered remote/,
  );

  const row = actions.bind({ store, itemId: task.id, args: { remote: "github.com/Acme/Site" } });
  assert.equal(row.itemId, task.id);
  assert.equal(row.state, "bound");
  assert.equal(row.branch, `winch/${task.id}`);
  assert.equal(row.base, "main");
  assert.equal(row.error, null);
  assert.equal(row.path, path.join(store.workspace.get(task.id).path, "repos", "github.com__Acme__Site"));
});

test("bind forwards base, branch and force to the repo layer", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  store.repo.remoteAdd({ remote: origin });

  const first = actions.bind({ store, itemId: task.id, args: { remote: origin, base: "main", branch: "feature/x" } });
  assert.equal(first.branch, "feature/x");
  assert.equal(first.base, "main");

  const moved = actions.bind({ store, itemId: task.id, args: { remote: origin, base: "trunk", branch: "feature/y" } });
  assert.equal(moved.branch, "feature/y");
  assert.equal(moved.base, "trunk");

  assert.throws(() => actions.bind({ store, itemId: task.id, args: { remote: origin, branch: "a..b" } }), /invalid branch/);
});

test("check probes the remote base without cloning", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  store.repo.remoteAdd({ remote: origin });

  assert.throws(() => actions.check({ store, itemId: task.id, args: {} }), /nothing bound/);

  actions.bind({ store, itemId: task.id, args: { remote: origin } });
  const ok = actions.check({ store, itemId: task.id, args: {} });
  assert.equal(ok.ok, true);
  assert.equal(ok.base, "main");
  assert.equal(ok.remote, origin);
  assert.equal(existsSync(store.repo.getRepo(origin).git_dir), false);

  store.repo.bind({ itemId: task.id, remote: origin, base: "trunk" });
  const bad = actions.check({ store, itemId: task.id, args: { timeoutMs: 5000 } });
  assert.equal(bad.ok, false);
  assert.equal(bad.base, "trunk");
  assert.ok(bad.error.length > 0);
});

test("checkout returns the checkout summary and honours force", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  store.repo.remoteAdd({ remote: origin });
  actions.bind({ store, itemId: task.id, args: { remote: origin } });

  const ready = await actions.checkout({ store, itemId: task.id, args: {} });
  assert.equal(ready.itemId, task.id);
  assert.equal(ready.state, "ready");
  assert.equal(ready.branch, `winch/${task.id}`);
  assert.equal(ready.base, "main");
  assert.equal(ready.error, null);
  assert.ok(existsSync(ready.path));

  writeFileSync(path.join(ready.path, "dirty.txt"), "uncommitted\n");
  await assert.rejects(() => actions.checkout({ store, itemId: task.id, args: {} }), /uncommitted changes/);

  const forced = await actions.checkout({ store, itemId: task.id, args: { force: true, timeoutMs: 10_000 } });
  assert.equal(forced.state, "ready");
  assert.equal(existsSync(path.join(forced.path, "dirty.txt")), false);
});

test("prune forwards dryRun and defaults to deleting idle clones", (t) => {
  const store = makeStore(t);
  // The repo key is the canonical remote — a resolved path — so lookups use
  // the resolved form: on Windows `/tmp/x` resolves against the cwd drive.
  const key = path.resolve("/tmp/winch-actions-prune");
  store.repo.remoteAdd({ remote: "/tmp/winch-actions-prune" });

  const dry = actions.prune({ store, args: { dryRun: true } });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.pruned.length, 1);
  assert.ok(store.repo.getRepo(key));

  const skipped = actions.prune({ store, args: { olderThanMs: 1_000_000_000_000 } });
  assert.deepEqual(skipped.pruned, []);
  assert.ok(store.repo.getRepo(key));

  const done = actions.prune({ store, args: {} });
  assert.equal(done.dryRun, false);
  assert.deepEqual(done.pruned.map((row) => row.id), [key]);
  assert.equal(store.repo.getRepo(key), null);
});

test("remote_add registers a remote and redacts credentials in its reply", (t) => {
  const store = makeStore(t);

  const row = actions.remote_add({
    store,
    args: { remote: "https://git:ghp_secret@github.com/Acme/Site.git" },
  });
  assert.equal(row.id, "github.com/Acme/Site");
  assert.equal(row.url, "https://github.com/Acme/Site.git");
  assert.equal(row.state, "bound");
  assert.equal(row.exists, false);
  assert.equal(store.repo.remoteList().length, 1);
});
