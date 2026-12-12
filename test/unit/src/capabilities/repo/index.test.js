import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { cleanupClosedLayers } from "../../../../../src/capabilities/index.js";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// A real remote on disk: the checkout path is exercised by actual git, not a
// mock, so a broken flag or a missing parent directory shows up as a failure.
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

test("bind records the remote and the path without cloning", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const row = store.repo.bind({ itemId: task.id, remote: "/tmp/winch-nope", base: "trunk" });

  assert.equal(row.state, "bound");
  assert.equal(row.base, "trunk");
  assert.equal(row.path, path.join(store.workspace.get(task.id).path, "repos", "default"));
  assert.equal(existsSync(row.path), false, "bind is a local write, never a clone");

  const read = store.repo.read(task.id);
  assert.equal(read.exists, false);
  assert.equal(read.since, row.updated_at);
});

test("checkout clones a real remote and the read sees it", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const origin = makeOrigin(t);

  store.repo.bind({ itemId: task.id, remote: origin });
  const row = await store.repo.checkout({ itemId: task.id });

  assert.equal(row.state, "ready");
  assert.equal(store.repo.read(task.id).exists, true);
  assert.equal(readFileSync(path.join(row.path, "README.md"), "utf8"), "hello\n");
});

test("a failed checkout is a state with a sentence, not a throw", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const missing = path.join(tmpdir(), `winch-missing-${Date.now()}.git`);

  store.repo.bind({ itemId: task.id, remote: missing });
  const row = await store.repo.checkout({ itemId: task.id });

  assert.equal(row.state, "failed");
  assert.ok(row.error.length > 0, "the operator gets a line, not a stack");
  assert.equal(store.repo.read(task.id).exists, false);
});

test("rebinding to another remote re-clones instead of fetching the old one", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const first = makeOrigin(t);
  const second = makeOrigin(t, "main");

  store.repo.bind({ itemId: task.id, remote: first });
  const row = await store.repo.checkout({ itemId: task.id });
  writeFileSync(path.join(row.path, "README.md"), "from the second remote\n");
  const { execFileSync: run } = await import("node:child_process");
  run("git", ["-C", row.path, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qam", "second"], { stdio: "ignore" });

  store.repo.bind({ itemId: task.id, remote: second });
  const again = await store.repo.checkout({ itemId: task.id });
  const origin = run("git", ["-C", again.path, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();

  assert.equal(again.state, "ready");
  assert.equal(origin, second, "the tree follows the row, not the previous remote");
});

test("rebinding clears a failure and keeps the path", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const missing = path.join(tmpdir(), `winch-missing-${Date.now()}.git`);

  store.repo.bind({ itemId: task.id, remote: missing });
  const failed = await store.repo.checkout({ itemId: task.id });
  const rebound = store.repo.bind({ itemId: task.id, remote: makeOrigin(t), base: "main" });

  assert.equal(failed.state, "failed");
  assert.equal(rebound.state, "bound");
  assert.equal(rebound.error, null);
  assert.equal(rebound.path, failed.path, "the path is the item's, not the remote's");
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

  assert.throws(() => store.capability.set("workspace", { enabled: false }), /repos still has rows/);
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

test("a bad remote or branch never reaches git", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "--upload-pack=evil" }), /invalid remote/);
  assert.throws(() => store.repo.bind({ itemId: task.id, remote: "/tmp/x", base: "-f" }), /invalid base/);
  assert.equal(store.repo.get(task.id), null);
});

test("the sweep drops the row and the tree of a closed task", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: makeOrigin(t) });
  const row = await store.repo.checkout({ itemId: task.id });
  const ws = store.workspace.get(task.id).path;

  store.task.update(task.id, { status: "done", actor: "test" });
  const removed = cleanupClosedLayers(store);

  assert.deepEqual(removed.map((r) => r.capability).sort(), ["repo", "workspace"]);
  assert.equal(store.repo.get(task.id), null);
  assert.equal(existsSync(row.path), false);
  assert.equal(existsSync(ws), false);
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

test("provision verifies a row and refuses to invent one", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.throws(() => store.repo.provision(task.id), /bind first/);
  store.repo.bind({ itemId: task.id, remote: "/tmp/x" });
  assert.equal(store.repo.provision(task.id).state, "bound");
});

test("the capability read carries the binding and the live existence", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.repo.bind({ itemId: task.id, remote: makeOrigin(t) });

  const before = store.capability.read("repo", task.id);
  assert.equal(before.enabled, true);
  assert.equal(before.data.exists, false);

  await store.repo.checkout({ itemId: task.id });
  const after = store.capability.read("repo", task.id);
  assert.equal(after.data.exists, true);
  assert.equal(after.data.state, "ready");
});
