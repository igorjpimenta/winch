import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { canonicalRemote, repoSlug } from "../../../../../src/capabilities/repo/remote.js";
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
  // A bare clone carries an origin naming its own source. Drop it: the fixture
  // must be a repository that never learned a remote, which is what the
  // adoption tests start from.
  git(["-C", bare, "remote", "remove", "origin"]);
  return bare;
}

function bindAndCheckoutOrigin(t, store, task) {
  const source = makeOrigin(t);
  const target = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: source });
  return store.repo.checkout({ itemId: task.id }).then((before) => {
    const clone = store.repo.getRepo(source).git_dir;
    const head = git(["--git-dir", clone, "rev-parse", `refs/heads/winch/${task.id}`]).trim();
    return { source, target, before, clone, head };
  });
}

test("a remote is identified by host and path, not by transport", () => {
  assert.equal(canonicalRemote("https://github.com/Acme/Site.git"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("git@github.com:Acme/Site.git"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("ssh://git@GitHub.com/Acme/Site"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("ssh://git@host:2222/x"), "host:2222/x", "an explicit port is part of the identity");
  assert.equal(canonicalRemote("git@host:2222/x"), "host/2222/x", "scp syntax has no port: that is a path");
  // A local path canonicalizes to the resolved path — see remote.test.js.
  assert.equal(canonicalRemote("/tmp/winch/x"), path.resolve("/tmp/winch/x"));
  assert.equal(canonicalRemote("/tmp/winch/x.git"), path.resolve("/tmp/winch/x.git"), "a local .git suffix may be a real name");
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
  assert.equal(row.path, path.join(store.workspace.get(task.id).path, "repos", repoSlug(row.repo_id)));
  assert.equal(existsSync(row.path), false, "bind is a local write, never a clone");
  assert.equal(store.repo.getRepo(row.repo_id).state, "bound");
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

  const shared = store.repo.getRepo(row.repo_id);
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
  assert.equal(first.repo_id, second.repo_id, "one repo row for one repository");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM repos").get().n, 1);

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
  assert.equal(store.repo.getRepo(bound.repo_id).state, "failed");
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
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM repos").get().n, 2, "the old clone is kept for reuse");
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

  assert.throws(() => store.capability.set("workspace", { enabled: false }), /repo_checkouts still has rows/);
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
  const shared = store.repo.getRepo(row.repo_id);
  const ws = store.workspace.get(task.id).path;

  store.task.update(task.id, { status: "done", actor: "test" });
  const removed = cleanupClosedLayers(store);

  assert.deepEqual(removed.map((r) => r.capability), ["repo", "workspace"], "dependents first");
  assert.equal(store.repo.get(task.id), null);
  assert.equal(existsSync(row.path), false);
  assert.equal(existsSync(ws), false);
  assert.ok(existsSync(shared.git_dir), "the clone outlives the task");
  assert.equal(store.repo.getRepo(row.repo_id).id, row.repo_id, "and so does the remote row");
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
  const pruned = store.repo.prune();
  assert.deepEqual(pruned.pruned.map((row) => row.id), [first.repo_id]);
  assert.deepEqual(pruned.kept, []);
  assert.equal(store.repo.getRepo(first.repo_id), null);
  assert.equal(existsSync(store.repo.getRepo(second.repo_id).git_dir), true, "a bound repository is never pruned");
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

test("checking out twice leaves a clean worktree alone", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: makeOrigin(t) });
  const first = await store.repo.checkout({ itemId: task.id });
  writeFileSync(path.join(first.path, "kept.txt"), "committed work\n");
  git(["-C", first.path, "add", "."]);
  git(["-C", first.path, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "kept"]);

  const second = await store.repo.checkout({ itemId: task.id });
  assert.equal(second.state, "ready");
  assert.equal(existsSync(path.join(second.path, "kept.txt")), true, "a repeat does not delete the tree");
  assert.equal(git(["-C", second.path, "rev-list", "--count", "HEAD"]).trim(), "2", "the branch is untouched");
});

test("checking out a dirty worktree refuses, and --force is the only way through", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: makeOrigin(t) });
  const first = await store.repo.checkout({ itemId: task.id });
  writeFileSync(path.join(first.path, "dirty.txt"), "uncommitted\n");

  await assert.rejects(() => store.repo.checkout({ itemId: task.id }), /uncommitted changes/);
  assert.equal(existsSync(path.join(first.path, "dirty.txt")), true, "the refusal leaves the tree intact");

  const forced = await store.repo.checkout({ itemId: task.id, force: true });
  assert.equal(forced.state, "ready");
  assert.equal(existsSync(path.join(forced.path, "dirty.txt")), false, "force discards, as it says");
});

test("a repeat bind changes nothing, and a move off a dirty tree refuses", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  const first = store.repo.bind({ itemId: task.id, remote: origin });
  await store.repo.checkout({ itemId: task.id });

  const before = store.repo.get(task.id).updated_at;
  const again = store.repo.bind({ itemId: task.id, remote: origin });
  assert.equal(again.state, "ready", "a no-op bind is not a reset");
  assert.equal(again.updated_at, before, "and it writes nothing");

  writeFileSync(path.join(again.path, "dirty.txt"), "uncommitted\n");
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: makeOrigin(t) }), /uncommitted changes/);
});

test("a story binds and checks out as one action", async (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const second = store.task.create({ storyId: story.id, title: "second", assigned: "agent-b", assigneeHarness: "system" });
  const origin = makeOrigin(t);

  const bound = store.repo.bindScope({ storyId: story.id, remote: origin });
  assert.equal(bound.count, 2);
  assert.deepEqual(bound.bound.map((row) => row.item_id).sort(), [task.id, second.id].sort());

  const checked = await store.repo.checkoutScope({ storyId: story.id });
  assert.equal(checked.count, 2);
  assert.equal(checked.failed, 0);
  assert.equal(new Set(checked.results.map((row) => row.path)).size, 2, "one worktree each");
});

test("the checkout is keyed to the workspace that holds it", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: makeOrigin(t) });

  const ws = store.workspace.get(task.id);
  const row = store.repo.get(task.id);
  assert.match(ws.id, /^WS-/);
  assert.match(row.id, /^CHK-/);
  assert.equal(row.workspace_id, ws.id);
  assert.equal(row.item_id, task.id, "the task id is derived through the workspace, not stored twice");

  store.db.prepare("DELETE FROM workspaces WHERE id=?").run(ws.id);
  assert.equal(store.repo.get(task.id), null, "the worktree row cascades with its directory");
});

test("a bound remote can be recorded before any task and reused by key", async (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const origin = makeOrigin(t);

  const remote = store.repo.remoteAdd({ remote: origin });
  assert.equal(remote.state, "bound");
  assert.equal(store.repo.get(task.id), null, "recording a remote binds nothing");

  const bound = store.repo.bind({ itemId: task.id, remote: remote.id });
  assert.equal(bound.repo_id, remote.id);
  assert.equal(store.repo.bindScope({ storyId: story.id, remote: remote.id }).count, 1, "the URL is not retyped");

  const listed = store.repo.remoteList();
  assert.deepEqual(listed.map((row) => row.id), [remote.id]);
  assert.equal(listed[0].checkouts, 1);
});

test("the check resolves the remote and the base without cloning", async (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const origin = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: origin });

  const ok = store.repo.checkScope({ storyId: story.id });
  assert.equal(ok.failed, 0);
  assert.equal(ok.results[0].base, "main");
  assert.equal(existsSync(store.repo.getRepo(store.repo.get(task.id).repo_id).git_dir), false, "checking clones nothing");

  store.repo.bind({ itemId: task.id, remote: origin, base: "trunk" });
  const bad = store.repo.checkScope({ itemId: task.id });
  assert.equal(bad.failed, 1);
  assert.match(bad.results[0].error, /trunk/);
});

test("the record never carries a credential from the URL", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: "https://git:ghp_secret@github.com/acme/site.git" });

  const read = store.capability.read("repo", task.id);
  assert.equal(read.data.remote, "https://github.com/acme/site.git");
  assert.equal(read.data.key, "github.com/acme/site");

  const notes = store.db.prepare("SELECT note FROM item_events WHERE item_id=? AND kind='repo.bound'").all(task.id).map((r) => r.note);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].includes("ghp_secret"), false, "the ledger keeps no secret");
  assert.match(notes[0], /https:\/\/github\.com\/acme\/site/);
});

test("the list reports the disk truth per task", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: makeOrigin(t) });
  const row = await store.repo.checkout({ itemId: task.id });
  writeFileSync(path.join(row.path, "dirty.txt"), "uncommitted\n");

  const [listed] = store.repo.list({ itemId: task.id });
  assert.equal(listed.item_id, task.id);
  assert.equal(listed.exists, true);
  assert.equal(listed.dirty, true);
  assert.equal(listed.state, "ready");
  assert.deepEqual(store.repo.list({ remote: "nope" }), []);
});

test("prune keeps a clone whose branches the network has never seen", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: makeOrigin(t) });
  const row = await store.repo.checkout({ itemId: task.id });
  writeFileSync(path.join(row.path, "work.txt"), "done but unpushed\n");
  git(["-C", row.path, "add", "."]);
  git(["-C", row.path, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "work"]);
  const key = row.repo_id;

  store.repo.drop(task.id, { actor: "test" });
  const kept = store.repo.prune();
  assert.deepEqual(kept.pruned, []);
  assert.deepEqual(kept.kept, [{ id: key, reason: "unpushed", branches: [row.branch] }]);
  assert.equal(store.repo.getRepo(key) !== null, true, "the only copy of the work survives");

  const dry = store.repo.prune({ dryRun: true, force: true });
  assert.deepEqual(dry.pruned.map((r) => r.id), [key]);
  assert.equal(store.repo.getRepo(key) !== null, true, "a dry run deletes nothing");

  const forced = store.repo.prune({ force: true });
  assert.deepEqual(forced.pruned.map((r) => r.id), [key]);
  assert.equal(store.repo.getRepo(key), null);
});

test("a path remote adopts the origin its source learned, in place", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const { source, target, before, clone, head } = await bindAndCheckoutOrigin(t, store, task);
  assert.equal(before.state, "ready");
  // The local repository gets a remote after the task is already checked out.
  git(["-C", source, "remote", "add", "origin", target]);
  assert.deepEqual(store.repo.adoptable(source), { adoptable: true, from: source, to: target, url: target });
  const [listed] = store.repo.list({ itemId: task.id });
  assert.equal(listed.adoptable, true, "the list says the identity is about to move");
  assert.equal(listed.adopt_to, target);
  assert.equal(store.repo.remoteList().find((r) => r.id === source).adoptable, true);

  const after = await store.repo.checkout({ itemId: task.id });
  assert.equal(after.state, "ready");
  assert.equal(after.repo_id, target, "the row names the repository, not the path that led to it");
  assert.equal(after.path, before.path, "the worktree stays where the session is working");
  assert.equal(store.repo.getRepo(source), null, "the old identity leaves no row behind");
  assert.equal(store.repo.getRepo(target).git_dir, clone, "the clone is kept, not re-created");
  assert.equal(git(["--git-dir", clone, "remote", "get-url", "origin"]).trim(), target, "the clone follows its source");
  assert.equal(git(["--git-dir", clone, "rev-parse", `refs/heads/winch/${task.id}`]).trim(), head, "the task branch survives");
  assert.equal(store.capability.read("repo", task.id).data.key, target);

  const notes = store.db.prepare("SELECT note FROM item_events WHERE item_id=? AND kind='repo.adopted'").all(task.id).map((r) => r.note);
  assert.deepEqual(notes, [`${source} -> ${target}`], "the ledger says the identity moved");

  const rebound = store.repo.bind({ itemId: task.id, remote: target });
  assert.equal(rebound.path, before.path, "a repeat bind keeps the adopted worktree where it is");
  assert.equal(existsSync(before.path), true);
});

test("a source with two remotes is a fork question, not a guess", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const source = makeOrigin(t);
  git(["-C", source, "remote", "add", "origin", makeOrigin(t)]);
  git(["-C", source, "remote", "add", "upstream", makeOrigin(t)]);

  store.repo.bind({ itemId: task.id, remote: source });
  const row = await store.repo.checkout({ itemId: task.id });

  assert.equal(row.state, "ready");
  assert.equal(row.repo_id, source, "an ambiguous source keeps its path identity");
  assert.equal(store.repo.adoptable(source).reason, "ambiguous");
});

test("a source that never learned a remote is left alone", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const source = makeOrigin(t);

  store.repo.bind({ itemId: task.id, remote: source });
  const row = await store.repo.checkout({ itemId: task.id });

  assert.equal(row.repo_id, source);
  assert.equal(store.repo.adoptable(source).reason, "no-origin");
  assert.deepEqual(store.db.prepare("SELECT note FROM item_events WHERE kind='repo.adopted'").all(), []);
});

test("an identity that already has a row is not merged", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const source = makeOrigin(t);
  const target = makeOrigin(t);
  store.repo.remoteAdd({ remote: target });
  git(["-C", source, "remote", "add", "origin", target]);

  store.repo.bind({ itemId: task.id, remote: source });
  const row = await store.repo.checkout({ itemId: task.id });

  assert.equal(row.repo_id, source);
  assert.equal(store.repo.adoptable(source).reason, "exists");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM repos").get().n, 2, "two clones of one repository are not silently merged");
});

test("the check reports an adoptable source without adopting it", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const source = makeOrigin(t);
  const target = makeOrigin(t);
  store.repo.bind({ itemId: task.id, remote: source });
  await store.repo.checkout({ itemId: task.id });
  git(["-C", source, "remote", "add", "origin", target]);

  const check = store.repo.checkScope({ itemId: task.id });
  assert.equal(check.failed, 0);
  assert.equal(store.repo.getRepo(source) !== null, true, "a check is a read: the identity is untouched");
});

test("a repo read says whether the clone is still on disk", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: makeOrigin(t) });
  const row = await store.repo.checkout({ itemId: task.id });

  const [before] = store.repo.remoteList();
  assert.equal(before.state, "ready");
  assert.equal(before.exists, true);

  // The directory goes away without winch being told: `state` keeps saying what
  // the last fetch did, so the read has to be the one that notices.
  rmSync(store.repo.getRepo(row.repo_id).git_dir, { recursive: true, force: true });
  const [after] = store.repo.remoteList();
  assert.equal(after.state, "ready", "state is the last fetch, not the disk");
  assert.equal(after.exists, false, "exists is the live truth");
  assert.deepEqual(after.unpushed, [], "a missing clone reports no branches, not an error");

  const again = await store.repo.checkout({ itemId: task.id });
  assert.equal(again.state, "ready", "the next checkout re-clones from nothing");
  assert.equal(store.repo.remoteList()[0].exists, true);
});

test("a repo that was recorded but never fetched says so", (t) => {
  const store = makeStore(t);
  const row = store.repo.remoteAdd({ remote: "/tmp/winch-never-cloned" });

  assert.equal(row.state, "bound");
  assert.equal(row.exists, false, "no clone on disk yet");
});
