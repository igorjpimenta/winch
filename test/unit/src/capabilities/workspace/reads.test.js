import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { createWorkspaceReads } from "../../../../../src/capabilities/workspace/reads.js";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

function readsFor(t) {
  const store = makeStore(t);
  return { store, reads: createWorkspaceReads({ db: store.db }) };
}

test("get returns null and read returns the empty shape when no row exists", (t) => {
  const { store, reads } = readsFor(t);
  store.capability.set("workspace", { enabled: false });
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S" });
  const task = store.task.create({ storyId: story.id, title: "T" });

  assert.equal(reads.get(task.id), null);
  assert.deepEqual(reads.read(task.id), { state: null, path: null, since: null, exists: false });
  assert.equal(reads.get("TASK-missing"), null);
  assert.deepEqual(reads.read("TASK-missing"), { state: null, path: null, since: null, exists: false });
});

test("read reports the row state, path, update time and directory presence", (t) => {
  const { store, reads } = readsFor(t);
  const { task } = seedHierarchy(store);
  const row = store.workspace.get(task.id);

  store.db.prepare("UPDATE workspaces SET state='draining', updated_at=1234 WHERE item_id=?").run(task.id);

  const raw = reads.get(task.id);
  assert.ok(raw);
  assert.equal(raw.item_id, task.id);
  assert.equal(raw.state, "draining");
  assert.equal(raw.path, row.path);
  assert.equal(raw.updated_at, 1234);
  assert.deepEqual(reads.read(task.id), {
    state: "draining",
    path: row.path,
    since: 1234,
    exists: true,
  });
});

test("read reports a vanished directory without recreating it or changing the row", (t) => {
  const { store, reads } = readsFor(t);
  const { task } = seedHierarchy(store);
  const row = store.workspace.get(task.id);

  rmSync(row.path, { recursive: true, force: true });
  const first = reads.read(task.id);
  assert.equal(first.exists, false);
  assert.equal(first.path, row.path);
  assert.equal(existsSync(row.path), false, "a read never repairs the directory");
  assert.equal(reads.get(task.id).state, "active", "a read never changes the row");
  assert.deepEqual(reads.read(task.id), first, "the second read is stable");
});
