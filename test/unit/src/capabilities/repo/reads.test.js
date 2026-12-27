import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { createRepoReads } from "../../../../../src/capabilities/repo/reads.js";
import { createRepoScope } from "../../../../../src/capabilities/repo/scope.js";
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
  const dir = mkdtempSync(path.join(tmpdir(), "winch-reads-origin-"));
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
  return { bare, work };
}

function makeReads(store, adoptable = () => ({ adoptable: false })) {
  const settings = { enabled: () => true };
  const scope = createRepoScope({ db: store.db, workspace: store.workspace, settings });
  return createRepoReads({ db: store.db, scope, adoptable });
}

function bindWithCredentials(store, task) {
  return store.repo.bind({
    itemId: task.id,
    remote: "https://git:secret@github.com/Acme/Site.git",
    base: "develop",
    branch: "feature/read",
    at: 1234,
  });
}

function bindOriginAndCheckout(t, store, task) {
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin.bare, at: 2000 });
  return store.repo.checkout({ itemId: task.id, at: 3000 }).then(() => origin);
}

function readAfterTreeRemoval(reads, task, ready) {
  rmSync(path.join(ready.path, ".git"), { recursive: true, force: true });
  return reads.read(task.id);
}

function makeListScenario(t, store) {
  const { story, task } = seedHierarchy(store);
  const second = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const broken = store.task.create({ storyId: story.id, title: "broken", status: "ready", assigned: "agent-c", assigneeHarness: "system" });
  const credential = store.task.create({ storyId: story.id, title: "credential", status: "ready", assigned: "agent-d", assigneeHarness: "system" });
  // The repo key is the canonical remote — a resolved path — so the
  // adoptable callback and row expectations key on the resolved form.
  const origin = "/tmp/winch-reads-origin";
  const originKey = path.resolve(origin);
  const brokenRemote = "/tmp/winch-reads-broken";
  const reads = makeReads(store, (id) =>
    id === originKey ? { adoptable: true, to: "github.com/Acme/Site" } : { adoptable: false, reason: "no-origin" });

  const firstRow = store.repo.bind({ itemId: task.id, remote: origin, base: "main", at: 1000 });
  store.repo.bind({ itemId: second.id, remote: origin, base: "develop", at: 1100 });
  const brokenRow = store.repo.bind({ itemId: broken.id, remote: brokenRemote, at: 1200 });
  mkdirSync(brokenRow.path, { recursive: true });
  writeFileSync(path.join(brokenRow.path, "junk.txt"), "not a repo\n");
  store.repo.bind({ itemId: credential.id, remote: "https://git:secret@github.com/Acme/Site.git", at: 1300 });
  return { task, second, broken, credential, origin, originKey, firstRow, reads };
}

function expectedListRow(task, origin, originKey, firstRow) {
  return {
    item_id: task.id,
    remote: origin,
    key: originKey,
    branch: `winch/${task.id}`,
    base: "main",
    path: firstRow.path,
    state: "bound",
    since: 1000,
    exists: false,
    dirty: false,
    remote_unpushed: [],
    adoptable: true,
    adopt_to: "github.com/Acme/Site",
  };
}

test("read returns an empty shape for unbound and unknown items", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const reads = makeReads(store);

  assert.deepEqual(reads.read(task.id), {
    remote: null,
    key: null,
    base: null,
    branch: null,
    path: null,
    state: null,
    since: null,
    exists: false,
    error: null,
  });
  assert.deepEqual(reads.read("ITM-missing"), reads.read(task.id));
});

test("read reflects credentials redaction, binding fields and live existence", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const reads = makeReads(store);
  const bound = bindWithCredentials(store, task);
  assert.deepEqual(reads.read(task.id), {
    remote: "https://github.com/Acme/Site.git",
    key: "github.com/Acme/Site",
    base: "develop",
    branch: "feature/read",
    path: bound.path,
    state: "bound",
    since: 1234,
    exists: false,
    error: null,
  });
  const origin = await bindOriginAndCheckout(t, store, task);
  const ready = reads.read(task.id);
  assert.equal(ready.remote, origin.bare);
  assert.equal(ready.key, origin.bare);
  assert.equal(ready.base, "main");
  assert.equal(ready.branch, `winch/${task.id}`);
  assert.equal(ready.state, "ready");
  assert.equal(ready.since, 3000);
  assert.equal(ready.exists, true);
  assert.equal(ready.error, null);
  const gone = readAfterTreeRemoval(reads, task, ready);
  assert.equal(gone.exists, false);
  assert.equal(gone.state, "ready");
});

test("read carries the error and failure state from a checkout", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const reads = makeReads(store);
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin.bare, base: "trunk", at: 1000 });

  const row = await store.repo.checkout({ itemId: task.id, at: 2000 });
  const read = reads.read(task.id);
  assert.equal(read.state, "failed");
  assert.equal(read.error, row.error);
  assert.match(read.error, /trunk/);
  assert.equal(read.exists, false);
  assert.equal(read.since, 2000);
});

test("list reports fields, disk truth, broken trees and adoptability", (t) => {
  const store = makeStore(t);
  const { task, second, broken, credential, origin, originKey, firstRow, reads } = makeListScenario(t, store);
  const rows = reads.list();
  assert.deepEqual(rows.map((row) => row.item_id), [task.id, second.id, broken.id, credential.id].sort());
  const byId = new Map(rows.map((row) => [row.item_id, row]));
  assert.deepEqual(byId.get(task.id), expectedListRow(task, origin, originKey, firstRow));
  assert.equal(byId.get(second.id).base, "develop");
  assert.equal(byId.get(second.id).adoptable, true);
  const brokenListed = byId.get(broken.id);
  assert.equal(brokenListed.state, "bound");
  assert.equal(brokenListed.exists, false);
  assert.equal(brokenListed.dirty, false);
  assert.equal(brokenListed.adoptable, false);
  assert.equal(brokenListed.adopt_to, null);
  const credentialListed = byId.get(credential.id);
  assert.equal(credentialListed.remote, "https://github.com/Acme/Site.git");
  assert.equal(credentialListed.key, "github.com/Acme/Site");
  assert.equal(credentialListed.adopt_to, null);
});

test("list reports dirty worktrees and shared unpushed branches per item", async (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const second = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const origin = makeOrigin(t);
  const reads = makeReads(store, () => ({ adoptable: false }));
  store.repo.bind({ itemId: task.id, remote: origin.bare });
  store.repo.bind({ itemId: second.id, remote: origin.bare });
  const first = await store.repo.checkout({ itemId: task.id });
  await store.repo.checkout({ itemId: second.id });

  writeFileSync(path.join(first.path, "dirty.txt"), "uncommitted\n");
  writeFileSync(path.join(first.path, "work.txt"), "committed\n");
  git(["-C", first.path, "add", "work.txt"]);
  git(["-C", first.path, "commit", "-qm", "task work"]);

  const rows = reads.list();
  const firstRow = rows.find((row) => row.item_id === task.id);
  const secondRow = rows.find((row) => row.item_id === second.id);
  assert.equal(firstRow.exists, true);
  assert.equal(firstRow.dirty, true);
  assert.equal(firstRow.state, "ready");
  assert.equal(secondRow.exists, true);
  assert.equal(secondRow.dirty, false);
  assert.equal(secondRow.state, "ready");
  assert.deepEqual(firstRow.remote_unpushed, [`winch/${task.id}`]);
  assert.deepEqual(secondRow.remote_unpushed, [`winch/${task.id}`]);
});

test("list honours item, story, epic and remote filters", (t) => {
  const store = makeStore(t);
  const { epic, story, task } = seedHierarchy(store);
  const second = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const otherEpic = store.epic.create({ title: "other" });
  const otherStory = store.story.create({ epicId: otherEpic.id, title: "other", status: "in_progress" });
  const outside = store.task.create({ storyId: otherStory.id, title: "outside", status: "ready", assigned: "agent-c", assigneeHarness: "system" });
  const reads = makeReads(store);

  store.repo.bind({ itemId: task.id, remote: "/tmp/winch-reads-a" });
  store.repo.bind({ itemId: second.id, remote: "/tmp/winch-reads-a" });
  store.repo.bind({ itemId: outside.id, remote: "/tmp/winch-reads-b" });

  assert.deepEqual(reads.list().map((row) => row.item_id), [task.id, second.id, outside.id].sort());
  assert.deepEqual(reads.list({ itemId: task.id }).map((row) => row.item_id), [task.id]);
  assert.deepEqual(reads.list({ storyId: story.id }).map((row) => row.item_id), [task.id, second.id].sort());
  assert.deepEqual(reads.list({ epicId: epic.id }).map((row) => row.item_id), [task.id, second.id].sort());
  assert.deepEqual(reads.list({ remote: "/tmp/winch-reads-a" }).map((row) => row.item_id), [task.id, second.id].sort());
  assert.deepEqual(reads.list({ remote: "nope" }), []);
  assert.deepEqual(reads.list({ itemId: "ITM-missing" }), []);
});

test("list does not stat a bound path as an existing worktree", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const reads = makeReads(store);
  const bound = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-reads-not-tree" });
  mkdirSync(bound.path, { recursive: true });

  const [row] = reads.list();
  assert.equal(existsSync(bound.path), true);
  assert.equal(row.exists, false);
  assert.equal(row.dirty, false);
});
