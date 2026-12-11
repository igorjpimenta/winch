// The item's capability list: enabled names that apply to its kind, plus any
// layer that is live for it.

import test from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy } from "../store/_helpers.js";

test("a task lists workspace; a story and an epic do not", (t) => {
  const store = makeStore(t);
  const { epic, story, task } = seedHierarchy(store);

  assert.deepEqual(task.capabilities, ["workspace"]);
  assert.deepEqual(story.capabilities, []);
  assert.deepEqual(epic.capabilities, []);
});

test("a draining layer stays listed while the capability is off", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  store.capability.set("workspace", { enabled: false });
  assert.equal(store.workspace.get(task.id).state, "draining");
  assert.deepEqual(store.item.get(task.id).capabilities, ["workspace"]);
});

test("a task with no layer and the capability off lists nothing", (t) => {
  const store = makeStore(t);
  store.capability.set("workspace", { enabled: false });
  const { story } = seedHierarchy(store);
  const task = store.task.create({ storyId: story.id, title: "off" });

  assert.deepEqual(store.item.get(task.id).capabilities, []);
});

test("an enabled row for a name no module implements is not announced", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.db.prepare("INSERT INTO capabilities(name, enabled, config_json, updated_at) VALUES ('ghost', 1, '{}', 1)").run();

  assert.deepEqual(store.item.get(task.id).capabilities, ["workspace"]);
});

test("tags are requirements; capabilities are what the item can use", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  store.task.update(task.id, { tags: ["gpu"] });
  const row = store.item.get(task.id);
  assert.deepEqual(row.tags, ["gpu"]);
  assert.deepEqual(row.capabilities, ["workspace"]);
});
