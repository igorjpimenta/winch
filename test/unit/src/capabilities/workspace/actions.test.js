import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { actions } from "../../../../../src/capabilities/workspace/actions.js";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

test("provision creates a missing layer and returns the read with the item id", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  store.capability.set("workspace", { enabled: false });
  const fresh = store.task.create({ storyId: story.id, title: "no layer" });
  store.capability.set("workspace", { enabled: true });
  assert.equal(store.workspace.get(fresh.id), null);

  const result = actions.provision({ store, itemId: fresh.id });
  const row = store.workspace.get(fresh.id);
  assert.equal(result.itemId, fresh.id);
  assert.equal(result.state, "active");
  assert.equal(result.path, store.workspace.pathFor(fresh.id));
  assert.equal(result.since, row.updated_at);
  assert.equal(result.exists, true);
  assert.ok(existsSync(row.path));
  assert.ok(task);
});

test("provision is idempotent and repairs a vanished directory without changing the row", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const first = actions.provision({ store, itemId: task.id });
  rmSync(first.path, { recursive: true, force: true });
  assert.equal(existsSync(first.path), false);

  const second = actions.provision({ store, itemId: task.id });
  assert.deepEqual(second, first);
  assert.equal(existsSync(first.path), true);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE item_id=?").get(task.id).n, 1);
});

test("provision returns the existing active layer", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const row = store.workspace.get(task.id);

  const result = actions.provision({ store, itemId: task.id });
  assert.equal(result.state, "active");
  assert.equal(result.path, row.path);
  assert.equal(result.since, row.updated_at);
  assert.equal(result.exists, true);
});

test("provision refuses while the capability is off and leaves no layer behind", (t) => {
  const store = makeStore(t);
  const { story } = seedHierarchy(store);
  store.capability.set("workspace", { enabled: false });
  const task = store.task.create({ storyId: story.id, title: "refused" });

  assert.throws(() => actions.provision({ store, itemId: task.id }), /workspace is off/);
  assert.equal(store.workspace.get(task.id), null);
});

test("provision refuses an unknown item and a non-task item", (t) => {
  const store = makeStore(t);
  const { story } = seedHierarchy(store);

  assert.throws(() => actions.provision({ store, itemId: "TASK-missing" }), /item not found/);
  assert.throws(() => actions.provision({ store, itemId: story.id }), /does not apply to a story/);
});
