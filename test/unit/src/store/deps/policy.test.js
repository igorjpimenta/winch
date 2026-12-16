import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeStore, seedHierarchy } from "../_helpers.js";
import { createStore } from "../../../../../src/store/index.js";
import { addDep, removeDep, depsResolved } from "../../../../../src/store/deps/policy.js";

function addTask(store, story, title) {
  return store.task.create({ storyId: story.id, title });
}

test("addDep rejects self-edges and missing endpoints", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = addTask(store, story, "other");

  assert.deepEqual(addDep(store, task.id, task.id), { ok: false, code: "self_edge" });
  assert.deepEqual(addDep(store, "missing-from", other.id), { ok: false, code: "from_not_found", id: "missing-from" });
  assert.deepEqual(addDep(store, task.id, "missing-to"), { ok: false, code: "to_not_found", id: "missing-to" });
  assert.equal(store.dep.all().length, 0);
});

test("addDep adds an edge and treats a duplicate as ok without duplicating rows", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = addTask(store, story, "other");

  assert.deepEqual(addDep(store, task.id, other.id), { ok: true });
  assert.ok(store.dep.get(task.id, other.id));
  const first = store.dep.get(task.id, other.id);

  assert.deepEqual(addDep(store, task.id, other.id), { ok: true });
  assert.equal(store.dep.all().length, 1);
  assert.equal(store.dep.get(task.id, other.id).created_at, first.created_at);
});

test("addDep rejects direct and transitive cycles with the closing path", (t) => {
  const store = makeStore(t);
  const { story } = seedHierarchy(store);
  const a = addTask(store, story, "a");
  const b = addTask(store, story, "b");
  const c = addTask(store, story, "c");

  assert.deepEqual(addDep(store, a.id, b.id), { ok: true });
  const direct = addDep(store, b.id, a.id);
  assert.equal(direct.ok, false);
  assert.equal(direct.code, "cycle");
  assert.deepEqual(direct.path, [b.id, a.id, b.id]);

  assert.deepEqual(addDep(store, b.id, c.id), { ok: true });
  const transitive = addDep(store, c.id, a.id);
  assert.equal(transitive.ok, false);
  assert.equal(transitive.code, "cycle");
  assert.deepEqual(transitive.path, [c.id, a.id, b.id, c.id]);
  assert.equal(store.dep.get(c.id, a.id), null);
});

test("addDep allows a diamond DAG", (t) => {
  const store = makeStore(t);
  const { story } = seedHierarchy(store);
  const a = addTask(store, story, "a");
  const b = addTask(store, story, "b");
  const c = addTask(store, story, "c");
  const d = addTask(store, story, "d");

  assert.deepEqual(addDep(store, a.id, b.id), { ok: true });
  assert.deepEqual(addDep(store, a.id, c.id), { ok: true });
  assert.deepEqual(addDep(store, b.id, d.id), { ok: true });
  assert.deepEqual(addDep(store, c.id, d.id), { ok: true });
  assert.equal(store.dep.all().length, 4);
});

test("addDep respects config.dfsNodes while searching for cycles", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-policy-"));
  const store = createStore({ dbPath: path.join(dir, "store.sqlite"), config: { dfsNodes: 2 } });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const a = addTask(store, story, "a");
  const b = addTask(store, story, "b");
  const c = addTask(store, story, "c");
  assert.deepEqual(addDep(store, a.id, b.id), { ok: true });
  assert.deepEqual(addDep(store, b.id, c.id), { ok: true });
  const cycle = addDep(store, c.id, a.id);
  assert.equal(cycle.ok, false);
  assert.equal(cycle.code, "cycle");
  assert.deepEqual(cycle.path, [c.id, a.id, b.id, c.id]);

  const deepDir = mkdtempSync(path.join(tmpdir(), "winch-policy-"));
  const deepStore = createStore({ dbPath: path.join(deepDir, "store.sqlite"), config: { dfsNodes: 2 } });
  t.after(() => {
    deepStore.close();
    rmSync(deepDir, { recursive: true, force: true });
  });
  const deepEpic = deepStore.epic.create({ title: "E", status: "in_progress" });
  const deepStory = deepStore.story.create({ epicId: deepEpic.id, title: "S", status: "in_progress" });
  const d1 = addTask(deepStore, deepStory, "d1");
  const d2 = addTask(deepStore, deepStory, "d2");
  const d3 = addTask(deepStore, deepStory, "d3");
  const d4 = addTask(deepStore, deepStory, "d4");
  assert.deepEqual(addDep(deepStore, d1.id, d2.id), { ok: true });
  assert.deepEqual(addDep(deepStore, d2.id, d3.id), { ok: true });
  assert.deepEqual(addDep(deepStore, d3.id, d4.id), { ok: true });
  assert.deepEqual(addDep(deepStore, d4.id, d1.id), { ok: true });
  assert.ok(deepStore.dep.get(d4.id, d1.id));
});

test("removeDep reports whether an edge existed", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = addTask(store, story, "other");

  assert.deepEqual(removeDep(store, task.id, other.id), { ok: false, code: "not_found" });
  addDep(store, task.id, other.id);
  assert.deepEqual(removeDep(store, task.id, other.id), { ok: true });
  assert.deepEqual(removeDep(store, task.id, other.id), { ok: false, code: "not_found" });
  assert.equal(store.dep.get(task.id, other.id), null);
});

test("depsResolved requires every dependency to be done or cancelled", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const done = addTask(store, story, "done");
  const cancelled = addTask(store, story, "cancelled");
  const open = addTask(store, story, "open");

  assert.equal(depsResolved(store, task.id), true);

  store.task.update(done.id, { status: "done" });
  store.task.update(cancelled.id, { status: "cancelled" });
  addDep(store, task.id, done.id);
  addDep(store, task.id, cancelled.id);
  assert.equal(depsResolved(store, task.id), true);

  store.task.update(open.id, { status: "blocked" });
  addDep(store, task.id, open.id);
  assert.equal(depsResolved(store, task.id), false);

  store.task.update(open.id, { status: "done" });
  assert.equal(depsResolved(store, task.id), true);

  removeDep(store, task.id, done.id);
  removeDep(store, task.id, cancelled.id);
  removeDep(store, task.id, open.id);
  assert.equal(depsResolved(store, task.id), true);
});

test("depsResolved blocks when a dependency target row is missing", () => {
  const fakeStore = {
    dep: { listOutgoing: () => [{ to_id: "gone" }] },
    item: { get: () => null },
  };
  assert.equal(depsResolved(fakeStore, "parent"), false);
});
