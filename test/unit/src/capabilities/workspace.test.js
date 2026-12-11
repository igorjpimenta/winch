import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { cleanupClosedWorkspaces, ensureWorkspace } from "../../../../src/capabilities/workspace.js";
import { makeStore, seedHierarchy } from "../store/_helpers.js";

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

test("cleanup drops the row and directory of a closed task", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const dir = store.workspace.get(task.id).path;

  store.task.update(task.id, { status: "done", actor: "test" });
  assert.deepEqual(cleanupClosedWorkspaces(store), [task.id]);
  assert.equal(store.workspace.get(task.id), null);
  assert.equal(existsSync(dir), false);

  const removed = store.event.listFor(task.id).filter((e) => e.kind === "workspace.removed");
  assert.equal(removed.length, 1);
  assert.equal(removed[0].note, dir, "the event keeps the path after the row is gone");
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
