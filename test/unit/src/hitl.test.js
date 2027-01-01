// hitl.test.js — generic HITL child detection, closure and parent cascade.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../src/store/index.js";
import { isHitlChild, openHitlChildren, hitlParents, closeHitlAndFreeParents } from "../../../src/hitl.js";

let dir, store, epic, story, task;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-hitl-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  epic = store.epic.create({ title: "E", status: "in_progress" });
  story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  task = store.task.create({ storyId: story.id, title: "T", status: "in_progress", assigned: "builder", assigneeHarness: "system" });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function addHitlChild(parentId, key = "hitl:human:test") {
  const child = store.task.create({
    storyId: story.id,
    title: "Review",
    status: "ready",
    assigned: "human",
    assigneeHarness: "human_in_the_loop",
    executionKind: "gate",
    childKey: key,
  });
  store.dep.addRaw({ fromId: parentId, toId: child.id });
  return child;
}

test("detects HITL children and lists open ones and parents", () => {
  const child = addHitlChild(task.id);
  assert.equal(isHitlChild(child), true);
  assert.equal(isHitlChild(task), false);
  assert.deepEqual(openHitlChildren(store, task.id).map((c) => c.id), [child.id]);
  assert.deepEqual(hitlParents(store, child.id).map((p) => p.id), [task.id]);
});

test("closeHitlAndFreeParents closes child, parent and cascades once", () => {
  const child = addHitlChild(task.id);
  store.dep.addRaw({ fromId: task.id, toId: child.id });
  const out = closeHitlAndFreeParents(store, task.id, { actor: "operator", resultSummary: "ok", note: "resolved" });
  assert.ok(out.doneTasks.includes(child.id));
  assert.ok(out.doneTasks.includes(task.id));
  assert.equal(store.task.get(child.id).status, "done");
  assert.equal(store.task.get(task.id).status, "done");
  const again = closeHitlAndFreeParents(store, task.id, { actor: "operator" });
  assert.deepEqual(again.doneTasks, []);
});
