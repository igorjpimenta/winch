import test from "node:test";
import assert from "node:assert/strict";
import { readyTasks } from "../../../src/ready-queue.js";
import { makeStore, seedHierarchy } from "./store/_helpers.js";

const ids = (rows) => rows.map((r) => r.task.id);

test("a task with no tags inherits its story's requirement", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  store.story.update(story.id, { tags: ["gpu"] });

  assert.deepEqual(ids(readyTasks(store, { capabilities: ["gpu"] })), [task.id]);
  assert.deepEqual(ids(readyTasks(store, { capabilities: ["cpu"] })), []);
});

test("the task's own tags win over the story's", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  store.story.update(story.id, { tags: ["verify"] });
  store.task.update(task.id, { tags: ["build"] });

  assert.deepEqual(ids(readyTasks(store, { capabilities: ["build"] })), [task.id]);
  assert.deepEqual(ids(readyTasks(store, { capabilities: ["verify"] })), []);
});

test("a task with no requirement is open to any offer", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.deepEqual(ids(readyTasks(store, { capabilities: [] })), [task.id]);
  assert.deepEqual(ids(readyTasks(store, { capabilities: ["anything"] })), [task.id]);
});
