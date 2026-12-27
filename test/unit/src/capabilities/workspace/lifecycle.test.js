import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createWorkspaceSettings } from "../../../../../src/capabilities/workspace/settings.js";
import { createWorkspaceReads } from "../../../../../src/capabilities/workspace/reads.js";
import { createWorkspaceLifecycle } from "../../../../../src/capabilities/workspace/lifecycle.js";
import { jsonIn } from "../../../../../src/store/core.js";
import { makeStore } from "../../store/_helpers.js";

function layerFor(t) {
  const store = makeStore(t);
  let clock = 1000;
  const appended = [];
  const settings = createWorkspaceSettings({
    db: store.db,
    jsonIn,
    defaultRoot: path.join(path.dirname(store.dbPath), "workspaces"),
  });
  const reads = createWorkspaceReads({ db: store.db });
  const lifecycle = createWorkspaceLifecycle({
    db: store.db,
    now: () => clock,
    appendEvent: (event) => appended.push(event),
    settings,
    get: reads.get,
  });
  return {
    store,
    settings,
    reads,
    lifecycle,
    appended,
    setClock: (value) => { clock = value; },
  };
}

function seedTask(store, title = "task", status = "ready") {
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title, status, assigned: "agent", assigneeHarness: "system" });
  return { epic, story, task };
}

function taskWithoutLayer(store, title = "task") {
  store.capability.set("workspace", { enabled: false });
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  return store.task.create({ storyId: story.id, title, status: "backlog" });
}

function seedClosedTasks(store) {
  const make = (title) => seedTask(store, title).task;
  return [make("a"), make("b"), make("c"), make("d"), make("e"), make("f"), make("g")];
}

test("create writes an active row and directory, and is idempotent on repeat", (t) => {
  const { store, settings, reads, lifecycle } = layerFor(t);
  const task = taskWithoutLayer(store);
  assert.equal(reads.get(task.id), null);

  const created = lifecycle.create({ itemId: task.id, at: 500 });
  assert.equal(created.item_id, task.id);
  assert.equal(created.state, "active");
  assert.equal(created.path, settings.pathFor(task.id));
  assert.equal(created.created_at, 500);
  assert.equal(created.updated_at, 500);
  assert.ok(existsSync(created.path));

  rmSync(created.path, { recursive: true, force: true });
  const again = lifecycle.create({ itemId: task.id, at: 900 });
  assert.equal(again.id, created.id);
  assert.equal(again.path, created.path);
  assert.equal(again.updated_at, 500, "a repeat create does not touch the row");
  assert.ok(existsSync(created.path), "a repeat create repairs the directory");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE item_id=?").get(task.id).n, 1);
});

test("create defaults its timestamps to the injected clock", (t) => {
  const { store, lifecycle, setClock } = layerFor(t);
  const task = taskWithoutLayer(store);

  setClock(2222);
  const row = lifecycle.create({ itemId: task.id });
  assert.equal(row.created_at, 2222);
  assert.equal(row.updated_at, 2222);
});

test("ensure creates a missing layer or directory without changing an existing state", (t) => {
  const { store, lifecycle, reads, settings } = layerFor(t);
  const first = taskWithoutLayer(store);

  const created = lifecycle.ensure(first.id, { at: 700 });
  assert.equal(created.state, "active");
  assert.equal(created.path, settings.pathFor(first.id));
  assert.equal(created.updated_at, 700);
  assert.ok(existsSync(created.path));

  assert.equal(lifecycle.drain({ at: 800 }), 1);
  rmSync(created.path, { recursive: true, force: true });
  const ensured = lifecycle.ensure(first.id, { at: 999 });
  assert.equal(ensured.state, "draining", "ensure never resurrects a draining layer");
  assert.equal(ensured.updated_at, 800, "ensure does not bump updated_at");
  assert.ok(existsSync(created.path), "ensure recreates the vanished directory");
  assert.deepEqual(reads.read(first.id).state, "draining");
});

test("drain and promote flip only the matching states and report change counts", (t) => {
  const { store, lifecycle, reads } = layerFor(t);
  const { task: a } = seedTask(store, "a");
  const { task: b } = seedTask(store, "b");
  const initialA = reads.get(a.id);

  assert.equal(lifecycle.drain({ at: 500 }), 2);
  assert.equal(reads.get(a.id).state, "draining");
  assert.equal(reads.get(b.id).state, "draining");
  assert.equal(reads.get(a.id).updated_at, 500);
  assert.equal(reads.get(a.id).created_at, initialA.created_at);
  assert.equal(lifecycle.drain({ at: 600 }), 0, "already draining rows are not changed");
  assert.equal(reads.get(b.id).updated_at, 500);

  store.db.prepare("UPDATE workspaces SET state='active' WHERE item_id=?").run(b.id);
  assert.equal(lifecycle.promote({ at: 700 }), 1, "only the draining row is promoted");
  assert.equal(reads.get(a.id).state, "active");
  assert.equal(reads.get(a.id).updated_at, 700);
  assert.equal(reads.get(b.id).updated_at, 500);
  assert.equal(lifecycle.promote({ at: 800 }), 0);
});

test("drop removes the directory and row and records workspace.removed with the path", (t) => {
  const { store, lifecycle, reads, appended } = layerFor(t);
  const { task } = seedTask(store);
  const row = reads.get(task.id);
  writeFileSync(path.join(row.path, "nested.txt"), "x");

  const dropped = lifecycle.drop(task.id, { at: 900, actor: "operator" });
  assert.equal(dropped.path, row.path);
  assert.equal(reads.get(task.id), null);
  assert.equal(existsSync(row.path), false);
  assert.equal(appended.length, 1);
  assert.deepEqual(appended[0], {
    itemId: task.id,
    fromStatus: "ready",
    toStatus: "ready",
    kind: "workspace.removed",
    actor: "operator",
    note: row.path,
    at: 900,
  });
});

test("drop defaults to the system actor and injected clock; a missing row is a no-op", (t) => {
  const { store, lifecycle, appended, setClock } = layerFor(t);
  const { task } = seedTask(store);
  setClock(4444);

  lifecycle.drop(task.id);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].actor, "system");
  assert.equal(appended[0].at, 4444);

  assert.equal(lifecycle.drop(task.id), null);
  assert.equal(lifecycle.drop("TASK-missing"), null);
  assert.equal(appended.length, 1, "dropping a missing row appends nothing");
});

test("drop still removes a row whose directory is already gone", (t) => {
  const { store, lifecycle, reads, appended } = layerFor(t);
  const { task } = seedTask(store);
  const row = reads.get(task.id);
  rmSync(row.path, { recursive: true, force: true });

  const dropped = lifecycle.drop(task.id, { at: 1 });
  assert.equal(dropped.item_id, task.id);
  assert.equal(reads.get(task.id), null);
  assert.equal(appended.length, 1);
});

test("removeDir deletes a nested tree and is safe on a missing path", (t) => {
  const { store, lifecycle } = layerFor(t);
  const scratch = path.join(path.dirname(store.dbPath), "scratch");
  mkdirSync(path.join(scratch, "nested"), { recursive: true });
  writeFileSync(path.join(scratch, "nested", "file.txt"), "x");

  lifecycle.removeDir(scratch);
  assert.equal(existsSync(scratch), false);
  assert.doesNotThrow(() => lifecycle.removeDir(scratch));
});

test("closedActive selects closed layers inside the retention window in close order", (t) => {
  const { store, settings, lifecycle, setClock } = layerFor(t);
  store.capability.set("workspace", { config: { retentionMs: 1000 } });
  setClock(10000);

  const [a, b, c, d, e, f, g] = seedClosedTasks(store);

  const close = (task, status, closedAt, state = "active") => {
    store.db.prepare("UPDATE item_state SET status=?, closed_at=? WHERE item_id=?").run(status, closedAt, task.id);
    store.db.prepare("UPDATE workspaces SET state=? WHERE item_id=?").run(state, task.id);
  };
  close(a, "done", 8000);
  close(b, "cancelled", 7000, "draining");
  close(c, "done", 9000);
  close(d, "done", 9001);
  close(e, "ready", 100);
  close(f, "done", 8500, "draining");
  close(g, "backlog", null);

  const rows = lifecycle.closedActive();
  assert.deepEqual(rows.map((r) => r.id), [b.id, a.id, f.id, c.id], "id is the item id and closed_at is ordered");
  assert.equal(rows[0].path, settings.pathFor(b.id));
  assert.deepEqual(lifecycle.closedActive(2).map((r) => r.id), [b.id, a.id]);

  store.capability.set("workspace", { config: { retentionMs: 2500 } });
  assert.deepEqual(lifecycle.closedActive().map((r) => r.id), [b.id], "a 2500ms retention leaves only b");

  store.capability.set("workspace", { config: { retentionMs: 0 } });
  assert.deepEqual(lifecycle.closedActive().map((r) => r.id), [b.id, a.id, f.id, c.id, d.id], "zero retention includes d");
});
