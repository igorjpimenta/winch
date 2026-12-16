import test from "node:test";
import assert from "node:assert/strict";
import { createRepoScope } from "../../../../../src/capabilities/repo/scope.js";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

function scopeFor(store) {
  const settings = { enabled: (name) => store.capability.enabled(name) };
  return createRepoScope({ db: store.db, workspace: store.workspace, settings });
}

test("owningWorkspace returns the task workspace and ensures its directory", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const row = scopeFor(store).owningWorkspace(task.id);
  assert.equal(row.item_id, task.id);
  assert.equal(row.state, "active");
  assert.equal(row.path, store.workspace.pathFor(task.id));
});

test("owningWorkspace refuses when the workspace capability is off", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.capability.set("workspace", { enabled: false });

  assert.throws(() => scopeFor(store).owningWorkspace(task.id), /workspace is off/);
});

test("taskIds resolves one item directly without inspecting it", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const scope = scopeFor(store);

  assert.deepEqual(scope.taskIds({ itemId: task.id }), [task.id]);
  assert.deepEqual(scope.taskIds({ itemId: "missing", storyId: "ignored" }), ["missing"]);
});

test("taskIds expands a story to its tasks in id order and rejects other kinds", (t) => {
  const store = makeStore(t);
  const { epic, story, task } = seedHierarchy(store);
  const otherStory = store.story.create({ epicId: epic.id, title: "other", status: "in_progress" });
  const second = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  store.task.create({ storyId: otherStory.id, title: "elsewhere", status: "ready", assigned: "agent-c", assigneeHarness: "system" });
  const scope = scopeFor(store);

  const ids = scope.taskIds({ storyId: story.id });
  assert.deepEqual(ids, [task.id, second.id].sort());
  assert.deepEqual(scope.taskIds({ storyId: otherStory.id }).length, 1);
  assert.throws(() => scope.taskIds({ storyId: task.id }), /--story takes a story, not a task/);
  assert.throws(() => scope.taskIds({ storyId: epic.id }), /--story takes a story, not a epic/);
  assert.throws(() => scope.taskIds({ storyId: "ITM-missing" }), /item not found/);
});

test("taskIds expands an epic to tasks under all of its stories", (t) => {
  const store = makeStore(t);
  const { epic, story, task } = seedHierarchy(store);
  const secondStory = store.story.create({ epicId: epic.id, title: "second", status: "in_progress" });
  const otherEpic = store.epic.create({ title: "other" });
  const otherStory = store.story.create({ epicId: otherEpic.id, title: "elsewhere", status: "in_progress" });
  const a = store.task.create({ storyId: story.id, title: "a", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const b = store.task.create({ storyId: secondStory.id, title: "b", status: "ready", assigned: "agent-c", assigneeHarness: "system" });
  store.task.create({ storyId: otherStory.id, title: "c", status: "ready", assigned: "agent-d", assigneeHarness: "system" });
  const scope = scopeFor(store);

  assert.deepEqual(scope.taskIds({ epicId: epic.id }), [task.id, a.id, b.id].sort());
  assert.throws(() => scope.taskIds({ epicId: story.id }), /--epic takes an epic, not a story/);
  assert.throws(() => scope.taskIds({ epicId: "ITM-missing" }), /item not found/);
});

test("taskIds refuses when no scope selector is supplied", (t) => {
  const store = makeStore(t);
  const scope = scopeFor(store);

  assert.throws(() => scope.taskIds({}), /one of --item, --story or --epic is required/);
  assert.throws(() => scope.taskIds(), /one of --item, --story or --epic is required/);
});
