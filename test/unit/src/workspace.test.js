// workspace.test.js — the workspace capability's layer: one directory per
// task, created with the task while enabled, drained when switched off,
// promoted in place when switched on, and dropped with the task's closure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../src/store/index.js";
import { cleanupClosedWorkspaces, ensureWorkspace } from "../../../src/capabilities/workspace.js";

function makeStore(t, { root } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-ws-"));
  const store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  // The root is deployment state on the capability row, not a process
  // variable; a test writes it the same way an operator would.
  if (root !== undefined) store.capability.set("workspace", { config: { root } });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

function tree(store) {
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S" });
  const task = store.task.create({ storyId: story.id, title: "T" });
  return { epic, story, task };
}

test("the registry seeds workspace enabled and the item names it", (t) => {
  const store = makeStore(t);
  const { epic, story, task } = tree(store);

  assert.equal(store.capability.enabled("workspace"), true);
  assert.deepEqual(store.capability.get("workspace").config, {});
  assert.deepEqual(store.capability.names(), ["workspace"]);
  assert.deepEqual(task.capabilities, ["workspace"]);
  assert.deepEqual(task.tags, []);
  assert.deepEqual(story.capabilities, [], "only tasks can carry a workspace");
  assert.deepEqual(epic.capabilities, []);
});

test("a task is born with its directory while the capability is on", (t) => {
  const store = makeStore(t);
  const { task } = tree(store);
  const row = store.workspace.get(task.id);

  assert.equal(row.state, "active");
  assert.equal(row.path, store.workspace.pathFor(task.id));
  assert.ok(existsSync(row.path));
});

test("switching off drains the layer and keeps the directory", (t) => {
  const store = makeStore(t);
  const { story, task } = tree(store);
  const dir = store.workspace.get(task.id).path;

  store.capability.set("workspace", { enabled: false });
  assert.equal(store.workspace.get(task.id).state, "draining");
  assert.deepEqual(store.item.get(task.id).capabilities, ["workspace"], "a draining layer stays named");
  assert.ok(existsSync(dir), "draining never deletes");

  const fresh = store.task.create({ storyId: story.id, title: "no layer while off" });
  assert.equal(store.workspace.get(fresh.id), null, "no new layer while off");
  assert.equal(ensureWorkspace(store, fresh.id), null, "a wake for it has no workspace capability");

  store.capability.set("workspace", { enabled: true });
  assert.equal(store.workspace.get(task.id).state, "active", "enabling promotes in place");
  assert.equal(store.workspace.get(fresh.id), null, "enabling never invents a row");
  assert.equal(ensureWorkspace(store, fresh.id).state, "active", "a wake after enabling creates it");
});

test("the capability read reports the layer without provisioning it", (t) => {
  const store = makeStore(t);
  const { story } = tree(store);

  store.capability.set("workspace", { enabled: false });
  const fresh = store.task.create({ storyId: story.id, title: "T-read" });
  store.capability.set("workspace", { enabled: true });

  assert.deepEqual(store.capability.read("workspace", fresh.id), {
    name: "workspace",
    itemId: fresh.id,
    enabled: true,
    state: null,
    path: null,
  });
  assert.equal(store.workspace.get(fresh.id), null, "a read creates no row");
});

test("cleanup drops the row and directory of a closed task", (t) => {
  const store = makeStore(t);
  const { task } = tree(store);
  const dir = store.workspace.get(task.id).path;

  store.task.update(task.id, { status: "done", actor: "test" });
  assert.deepEqual(cleanupClosedWorkspaces(store), [task.id]);
  assert.equal(store.workspace.get(task.id), null);
  assert.equal(existsSync(dir), false);

  const removed = store.event.listFor(task.id).filter((e) => e.kind === "workspace.removed");
  assert.equal(removed.length, 1);
  assert.equal(removed[0].note, dir, "the event keeps the path after the row is gone");
});

test("tags are requirements; capabilities are what the item can use", (t) => {
  const store = makeStore(t);
  const { task } = tree(store);

  store.task.update(task.id, { tags: ["gpu"] });
  const row = store.item.get(task.id);
  assert.deepEqual(row.tags, ["gpu"]);
  assert.deepEqual(row.capabilities, ["workspace"]);
});

test("the layer root comes from the capability config", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-ws-root-"));
  const first = path.join(dir, "first");
  const second = path.join(dir, "second");
  const store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  assert.equal(store.workspaceRoot, path.join(dir, "workspaces"), "no configured root: beside the database");

  store.capability.set("workspace", { config: { root: first } });
  const { story, task } = tree(store);
  assert.equal(store.capability.get("workspace").config.root, first);
  assert.equal(store.workspace.get(task.id).path, path.join(first, task.id));

  store.capability.set("workspace", { config: { root: second } });
  const later = store.task.create({ storyId: story.id, title: "T-root-2" });
  assert.equal(store.workspace.get(task.id).path, path.join(first, task.id), "a written path is not relocated");
  assert.equal(store.workspace.get(later.id).path, path.join(second, later.id));
  assert.equal(store.capability.read("workspace", later.id).path, path.join(second, later.id));
  assert.ok(existsSync(path.join(second, later.id)));
});
