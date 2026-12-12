import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { canonicalRemote, repoSlug } from "../../../../../src/capabilities/repo/index.js";
import { cleanupClosedLayers } from "../../../../../src/capabilities/index.js";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

function git(args, opts = {}) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
}

// A real remote on disk: worktrees, refs and lock contention are exercised by
// actual git, not a mock.
function makeOrigin(t, branch = "main") {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-origin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  mkdirSync(work, { recursive: true });
  git(["init", "-q", "-b", branch, work]);
  writeFileSync(path.join(work, "README.md"), "hello\n");
  git(["-C", work, "add", "."]);
  git(["-C", work, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init"]);
  const bare = path.join(dir, "origin.git");
  git(["clone", "-q", "--bare", work, bare]);
  return bare;
}

test("a remote is identified by host and path, not by transport", () => {
  assert.equal(canonicalRemote("https://github.com/Acme/Site.git"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("git@github.com:Acme/Site.git"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("ssh://git@GitHub.com/Acme/Site"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("ssh://git@host:2222/x"), "host:2222/x", "an explicit port is part of the identity");
  assert.equal(canonicalRemote("git@host:2222/x"), "host/2222/x", "scp syntax has no port: that is a path");
  assert.equal(canonicalRemote("/tmp/winch/x"), "/tmp/winch/x");
  assert.equal(canonicalRemote("/tmp/winch/x.git"), "/tmp/winch/x.git", "a local .git suffix may be a real name");
  assert.throws(() => canonicalRemote("acme/site"), /must be a URL/);
  assert.throws(() => canonicalRemote("--upload-pack=evil"), /invalid remote/);
});

test("bind records a remote and a worktree path without cloning", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const row = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-nope", base: "trunk" });

  assert.equal(row.state, "bound");
  assert.equal(row.base, "trunk");
  assert.equal(row.branch, `winch/${task.id}`);
  assert.equal(row.path, path.join(store.workspace.get(task.id).path, "repos", repoSlug(row.remote_id)));
  assert.equal(existsSync(row.path), false, "bind is a local write, never a clone");
  assert.equal(store.repo.getRemote(row.remote_id).state, "bound");
});

test("checkout clones once and adds a worktree on the task's branch", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);

  store.repo.bind({ itemId: task.id, remote: origin });
  const row = await store.repo.checkout({ itemId: task.id });

  assert.equal(row.state, "ready");
  assert.equal(store.repo.read(task.id).exists, true);
  assert.equal(readFileSync(path.join(row.path, "README.md"), "utf8"), "hello\n");
  assert.equal(git(["-C", row.path, "rev-parse", "--abbrev-ref", "HEAD"]).trim(), `winch/${task.id}`);

  const shared = store.repo.getRemote(row.remote_id);
  assert.equal(shared.state, "ready");
  assert.ok(existsSync(path.join(shared.git_dir, "HEAD")), "the shared clone is bare and lives outside the workspace");
  assert.ok(!shared.git_dir.startsWith(store.workspace.get(task.id).path), "the clone outlives the workspace");
});

test("two tasks on one remote share the clone and get separate worktrees", async (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = store.task.create({ storyId: story.id, title: "second", assigned: "agent-b", assigneeHarness: "system" });
  const origin = makeOrigin(t);

  const first = store.repo.bind({ itemId: task.id, remote: origin });
  const second = store.repo.bind({ itemId: other.id, remote: origin.replace(/\/?$/, "/") });
  assert.equal(first.remote_id, second.remote_id, "one remote row for one repository");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM remotes").get().n, 1);

  const a = await store.repo.checkout({ itemId: task.id });
  const b = await store.repo.checkout({ itemId: other.id });

  assert.equal(a.state, "ready");
  assert.equal(b.state, "ready");
  assert.notEqual(a.path, b.path);
  assert.equal(git(["-C", a.path, "rev-parse", "--abbrev-ref", "HEAD"]).trim(), `winch/${task.id}`);
  assert.equal(git(["-C", b.path, "rev-parse", "--abbrev-ref", "HEAD"]).trim(), `winch/${other.id}`);
  const commonA = git(["-C", a.path, "rev-parse", "--git-common-dir"]).trim();
  const commonB = git(["-C", b.path, "rev-parse", "--git-common-dir"]).trim();
  assert.equal(path.resolve(a.path, commonA), path.resolve(b.path, commonB), "one object store");
});

test("a failed clone is a state with a sentence, and it marks the remote", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const missing = path.join(tmpdir(), `winch-missing-${Date.now()}.git`);

  const bound = store.repo.bind({ itemId: task.id, remote: missing });
  const row = await store.repo.checkout({ itemId: task.id });

  assert.equal(row.state, "failed");
  assert.ok(row.error.length > 0, "the operator gets a line, not a stack");
  assert.equal(store.repo.read(task.id).exists, false);
  assert.equal(store.repo.getRemote(bound.remote_id).state, "failed");
});

test("rebinding to another remote moves the worktree and releases the old one", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const first = makeOrigin(t);
  const second = makeOrigin(t);

  const bound = store.repo.bind({ itemId: task.id, remote: first });
  const row = await store.repo.checkout({ itemId: task.id });
  const oldPath = row.path;

  const rebound = store.repo.bind({ itemId: task.id, remote: second });
  assert.notEqual(rebound.path, oldPath);
  assert.equal(existsSync(oldPath), false, "the previous worktree is gone from the workspace");

  const again = await store.repo.checkout({ itemId: task.id });
  assert.equal(again.state, "ready");
  assert.equal(git(["-C", again.path, "remote", "get-url", "origin"]).trim(), second);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM remotes").get().n, 2, "the old clone is kept for reuse");
});

test("only a task binds, and only while both capabilities are on", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);

  assert.throws(() => store.repo.bind({ itemId: story.id, remote: "/tmp/x" }), /only tasks/);
  store.capability.set("repo", { enabled: false });
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x" }), /capability is off/);
});

test("the dependency is refused at the toggle, not just at bind", (t) => {
  const store = makeStore(t);
  store.capability.set("repo", { enabled: false });
  store.capability.set("workspace", { enabled: false });

  assert.throws(() => store.capability.set("repo", { enabled: true }), /requires workspace/);
  assert.equal(store.capability.enabled("repo"), false, "off by dependency, not by its own row");

  store.capability.set("workspace", { enabled: true });
  store.capability.set("repo", { enabled: true });
  assert.equal(store.capability.enabled("repo"), true);
});

test("a bound checkout blocks disabling the workspace", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: "/tmp/x" });

  assert.throws(() => store.capability.set("workspace", { enabled: false }), /checkouts still has rows/);
  assert.equal(store.workspace.get(task.id).state, "active");
});

test("the item lists repo only once something is bound", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.deepEqual(store.item.get(task.id).capabilities, ["workspace"]);
  store.repo.bind({ itemId: task.id, remote: "/tmp/x" });
  assert.deepEqual(store.item.get(task.id).capabilities, ["repo", "workspace"]);

  store.capability.set("repo", { enabled: false });
  assert.deepEqual(store.item.get(task.id).capabilities, ["repo", "workspace"], "draining stays listed");
});

test("a bad branch never reaches git", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x", base: "-f" }), /invalid base/);
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x", branch: "a..b" }), /invalid branch/);
  assert.equal(store.repo.get(task.id), null);
});

test("the sweep releases the worktree and keeps the shared clone", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: makeOrigin(t) });
  const row = await store.repo.checkout({ itemId: task.id });
  const shared = store.repo.getRemote(row.remote_id);
  const ws = store.workspace.get(task.id).path;

  store.task.update(task.id, { status: "done", actor: "test" });
  const removed = cleanupClosedLayers(store);

  assert.deepEqual(removed.map((r) => r.capability), ["repo", "workspace"], "dependents first");
  assert.equal(store.repo.get(task.id), null);
  assert.equal(existsSync(row.path), false);
  assert.equal(existsSync(ws), false);
  assert.ok(existsSync(shared.git_dir), "the clone outlives the task");
  assert.equal(store.repo.getRemote(row.remote_id).id, row.remote_id, "and so does the remote row");
});

test("prune deletes only clones no task points at", async (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = store.task.create({ storyId: story.id, title: "second", assigned: "agent-b", assigneeHarness: "system" });
  const a = makeOrigin(t);
  const b = makeOrigin(t);

  const first = store.repo.bind({ itemId: task.id, remote: a });
  const second = store.repo.bind({ itemId: other.id, remote: b });
  await store.repo.checkout({ itemId: other.id });

  store.repo.drop(task.id, { actor: "test" });
  assert.deepEqual(store.repo.prune(), [first.remote_id]);
  assert.equal(store.repo.getRemote(first.remote_id), null);
  assert.equal(existsSync(store.repo.getRemote(second.remote_id).git_dir), true, "a bound remote is never pruned");
});

test("bind writes an item event, so the ledger answers when the binding changed", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  store.repo.bind({ itemId: task.id, remote: "/tmp/x" });
  store.repo.bind({ itemId: task.id, remote: "/tmp/y", base: "trunk" });
  const events = store.db.prepare("SELECT kind, note FROM item_events WHERE item_id=? AND kind='repo.bound' ORDER BY id").all(task.id);

  assert.equal(events.length, 2);
  assert.match(events[1].note, /\/tmp\/y @ trunk/);
});

test("the read carries the binding, the branch and the live existence", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin });

  const before = store.capability.read("repo", task.id);
  assert.equal(before.enabled, true);
  assert.equal(before.data.exists, false);
  assert.equal(before.data.branch, `winch/${task.id}`);

  await store.repo.checkout({ itemId: task.id });
  const after = store.capability.read("repo", task.id);
  assert.equal(after.data.exists, true);
  assert.equal(after.data.state, "ready");
});
