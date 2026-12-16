import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { ensureWorkspace } from "../../../../../src/capabilities/workspace/index.js";
import { cleanupClosedLayers } from "../../../../../src/capabilities/index.js";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

test("a task is born with its directory while the capability is on", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const row = store.workspace.get(task.id);

  assert.equal(row.state, "active");
  assert.equal(row.path, store.workspace.pathFor(task.id));
  assert.ok(existsSync(row.path));
});

test("switching off drains the layer and keeps the directory", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const dir = store.workspace.get(task.id).path;

  store.capability.set("workspace", { enabled: false });
  assert.equal(store.workspace.get(task.id).state, "draining");
  assert.ok(existsSync(dir), "draining never deletes");

  const fresh = store.task.create({ storyId: story.id, title: "no layer while off" });
  assert.equal(store.workspace.get(fresh.id), null, "no new layer while off");
  assert.equal(ensureWorkspace(store, fresh.id), null);

  store.capability.set("workspace", { enabled: true });
  assert.equal(store.workspace.get(task.id).state, "active", "enabling promotes in place");
  assert.equal(store.workspace.get(fresh.id), null, "enabling never invents a row");
  assert.equal(ensureWorkspace(store, fresh.id).state, "active");
});

test("the read carries the state, the path, when it changed and whether the directory is there", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const row = store.workspace.get(task.id);

  const read = store.workspace.read(task.id);
  assert.equal(read.state, "active");
  assert.equal(read.path, row.path);
  assert.equal(read.since, row.updated_at);
  assert.equal(read.exists, true);

  rmSync(row.path, { recursive: true, force: true });
  assert.equal(store.workspace.read(task.id).exists, false, "a vanished directory is reported, not repaired");
});

test("cleanup drops the row and directory of a closed task", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const dir = store.workspace.get(task.id).path;

  store.task.update(task.id, { status: "done", actor: "test" });
  assert.deepEqual(cleanupClosedLayers(store).map((r) => r.itemId), [task.id]);
  assert.equal(store.workspace.get(task.id), null);
  assert.equal(existsSync(dir), false);

  const removed = store.event.listFor(task.id).filter((e) => e.kind === "workspace.removed");
  assert.equal(removed.length, 1);
  assert.equal(removed[0].note, dir, "the event keeps the path after the row is gone");
});

test("a retention window keeps a closed task's directory until it expires", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const dir = store.workspace.get(task.id).path;

  store.capability.set("workspace", { config: { retentionMs: 60000 } });
  store.task.update(task.id, { status: "done", actor: "test" });

  assert.deepEqual(cleanupClosedLayers(store), [], "still inside the window");
  assert.ok(existsSync(dir));

  store.db.prepare("UPDATE item_state SET closed_at=? WHERE item_id=?").run(Date.now() - 61000, task.id);
  assert.deepEqual(cleanupClosedLayers(store).map((r) => r.itemId), [task.id]);
  assert.equal(existsSync(dir), false);
});

test("the config is validated before it can become a root", (t) => {
  const store = makeStore(t);

  assert.throws(() => store.capability.set("workspace", { config: { root: "relative-dir" } }), /must be absolute/);
  assert.throws(() => store.capability.set("workspace", { config: { rooot: "/tmp/x" } }), /unknown config key/);
  assert.throws(() => store.capability.set("workspace", { config: { retentionMs: -1 } }), /non-negative integer/);
  assert.throws(() => store.capability.set("workspace", { config: { retentionMs: "1d" } }), /non-negative integer/);
});

test("the layer root comes from the capability config", (t) => {
  const store = makeStore(t);
  const first = path.join(path.dirname(store.dbPath), "first");
  const second = path.join(path.dirname(store.dbPath), "second");

  assert.equal(store.workspaceRoot, path.join(path.dirname(store.dbPath), "workspaces"));

  store.capability.set("workspace", { config: { root: first } });
  const { story, task } = seedHierarchy(store);
  assert.equal(store.capability.get("workspace").config.root, first);
  assert.equal(store.workspace.get(task.id).path, path.join(first, task.id));

  store.capability.set("workspace", { config: { root: second } });
  const later = store.task.create({ storyId: story.id, title: "T-root-2" });
  assert.equal(store.workspace.get(task.id).path, path.join(first, task.id), "a written path is not relocated");
  assert.equal(store.workspace.get(later.id).path, path.join(second, later.id));
  assert.ok(existsSync(path.join(second, later.id)));
});
