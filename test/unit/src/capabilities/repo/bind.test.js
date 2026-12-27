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
  const dir = mkdtempSync(path.join(tmpdir(), "winch-bind-origin-"));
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

function bindFirstRepo(store, task) {
  return store.repo.bind({
    itemId: task.id,
    remote: "  https://git:secret@github.com/Acme/Site.git  ",
    base: "  release/1  ",
    branch: "feature/one",
    at: 4242,
  });
}

test("bind refuses without the capability, for unknown items and for non-task kinds", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);

  assert.throws(() => store.repo.bind({ itemId: "ITM-missing", remote: "/tmp/x" }), /item not found/);
  assert.throws(() => store.repo.bind({ itemId: story.id, remote: "/tmp/x" }), /only tasks/);
  assert.throws(() => store.repo.bind({ itemId: store.epic.create({ title: "e" }).id, remote: "/tmp/x" }), /only tasks/);

  store.capability.set("repo", { enabled: false });
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x" }), /capability is off/);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM repos").get().n, 0);
});

test("bind requires the workspace capability and validates names before writing", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x", base: "-f" }), /invalid base/);
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x", base: "a..b" }), /invalid base/);
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x", branch: "a..b" }), /invalid branch/);
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x", branch: "winch/x/" }), /invalid branch/);
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "--evil" }), /invalid remote/);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM repos").get().n, 0);
  assert.equal(store.repo.get(task.id), null);
  assert.deepEqual(store.event.listFor(task.id).filter((e) => e.kind === "repo.bound"), []);

  store.capability.set("workspace", { enabled: false });
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x" }), /workspace is off/);
});

test("a first bind records repo, checkout, path and ledger note with deterministic timing", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const row = bindFirstRepo(store, task);

  assert.equal(row.state, "bound");
  assert.equal(row.base, "release/1");
  assert.equal(row.branch, "feature/one");
  assert.equal(row.repo_id, "github.com/Acme/Site");
  assert.equal(row.path, path.join(store.workspace.get(task.id).path, "repos", "github.com__Acme__Site"));
  assert.equal(row.created_at, 4242);
  assert.equal(row.updated_at, 4242);
  assert.equal(row.error, null);
  assert.equal(existsSync(row.path), false);

  const repo = store.repo.getRepo("github.com/Acme/Site");
  assert.equal(repo.url, "https://git:secret@github.com/Acme/Site.git");
  assert.equal(repo.state, "bound");
  assert.equal(repo.created_at, 4242);
  assert.equal(repo.last_fetch_at, null);
  const events = store.db.prepare("SELECT * FROM item_events WHERE item_id=? AND kind='repo.bound'").all(task.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, "operator");
  assert.equal(events[0].from_status, "ready");
  assert.equal(events[0].to_status, "ready");
  assert.equal(events[0].created_at, 4242);
  assert.equal(events[0].note, `${row.path} <- https://github.com/Acme/Site.git @ release/1 (feature/one)`);
  assert.equal(events[0].note.includes("secret"), false);
});

test("binding another transport for the same identity reuses the repo and updates its URL", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });

  const first = store.repo.bind({ itemId: task.id, remote: "https://github.com/Acme/Site.git", at: 100 });
  const second = store.repo.bind({ itemId: other.id, remote: "git@github.com:Acme/Site.git", at: 200 });

  assert.equal(first.repo_id, second.repo_id);
  assert.equal(first.repo_id, "github.com/Acme/Site");
  assert.notEqual(first.path, second.path);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM repos").get().n, 1);
  const repo = store.repo.getRepo("github.com/Acme/Site");
  assert.equal(repo.url, "git@github.com:Acme/Site.git");
  assert.equal(repo.created_at, 100);
  assert.equal(repo.updated_at, 200);
});

test("a repeat bind that changes nothing is a no-op and keeps the row state", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const first = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-bind-same", at: 1000 });
  store.db.prepare("UPDATE repo_checkouts SET state='ready' WHERE id=?").run(first.id);

  const again = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-bind-same", at: 2000 });
  assert.equal(again.id, first.id);
  assert.equal(again.state, "ready");
  assert.equal(again.updated_at, 1000);
  const notes = store.db.prepare("SELECT note FROM item_events WHERE item_id=? AND kind='repo.bound'").all(task.id);
  assert.equal(notes.length, 1);
});

test("changing base or branch rewrites the checkout and clears prior failure", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const first = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-bind-change", at: 1000 });
  store.db.prepare("UPDATE repo_checkouts SET state='failed', error='boom' WHERE id=?").run(first.id);

  const second = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-bind-change", base: "develop", branch: "feature/two", at: 2000 });
  assert.equal(second.id, first.id);
  assert.equal(second.state, "bound");
  assert.equal(second.error, null);
  assert.equal(second.base, "develop");
  assert.equal(second.branch, "feature/two");
  assert.equal(second.path, first.path);
  assert.equal(second.updated_at, 2000);
  const notes = store.db.prepare("SELECT note FROM item_events WHERE item_id=? AND kind='repo.bound' ORDER BY id").all(task.id);
  assert.equal(notes.length, 2);
  assert.match(notes[1].note, /@ develop \(feature\/two\)/);
});

test("rebinding to another remote moves the worktree and refuses a dirty tree unless forced", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const firstOrigin = makeOrigin(t);
  const secondOrigin = makeOrigin(t);

  const bound = store.repo.bind({ itemId: task.id, remote: firstOrigin, at: 1000 });
  const checked = await store.repo.checkout({ itemId: task.id, at: 1500 });
  assert.equal(checked.state, "ready");
  writeFileSync(path.join(checked.path, "dirty.txt"), "uncommitted\n");

  assert.throws(
    () => store.repo.bind({ itemId: task.id, remote: secondOrigin, at: 2000 }),
    /uncommitted changes/,
  );
  const unchanged = store.repo.get(task.id);
  assert.equal(unchanged.repo_id, firstOrigin);
  assert.equal(unchanged.path, bound.path);
  assert.equal(existsSync(path.join(checked.path, "dirty.txt")), true);

  const moved = store.repo.bind({ itemId: task.id, remote: secondOrigin, at: 3000, force: true });
  assert.equal(moved.repo_id, secondOrigin);
  assert.notEqual(moved.path, bound.path);
  assert.equal(moved.state, "bound");
  assert.equal(existsSync(bound.path), false);
  assert.equal(store.repo.getRepo(firstOrigin).id, firstOrigin);
  assert.equal(store.repo.getRepo(secondOrigin).id, secondOrigin);
});

test("rebinding away from a broken directory does not demand force", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const first = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-bind-broken-a", at: 100 });
  mkdirSync(first.path, { recursive: true });
  writeFileSync(path.join(first.path, "junk.txt"), "not a repo\n");

  const second = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-bind-broken-b", at: 200 });
  assert.notEqual(second.repo_id, first.repo_id);
  assert.equal(existsSync(first.path), false);
});

test("bindScope binds every task under a story and reports the count", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const second = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const emptyStory = store.story.create({ epicId: store.epic.create({ title: "other" }).id, title: "empty", status: "in_progress" });

  const result = store.repo.bindScope({ storyId: story.id, remote: "/tmp/winch-bind-scope", base: "develop", at: 7000 });
  assert.equal(result.count, 2);
  assert.deepEqual(result.bound.map((row) => row.item_id).sort(), [task.id, second.id].sort());
  for (const row of result.bound) {
    assert.equal(row.base, "develop");
    assert.equal(row.branch, `winch/${row.item_id}`);
    assert.equal(row.created_at, 7000);
    assert.equal(row.state, "bound");
  }

  assert.deepEqual(store.repo.bindScope({ storyId: emptyStory.id, remote: "/tmp/winch-bind-scope" }), { bound: [], count: 0 });
  const single = store.repo.bindScope({ itemId: task.id, remote: "/tmp/winch-bind-scope" });
  assert.equal(single.count, 1);
  assert.equal(single.bound[0].item_id, task.id);
});
