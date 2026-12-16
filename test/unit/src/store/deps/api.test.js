import test from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy } from "../_helpers.js";

function secondTask(store, story, title = "second") {
  return store.task.create({ storyId: story.id, title });
}

test("dep.addRaw stores an edge with joined item kinds and is idempotent", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = secondTask(store, story);

  const edge = store.dep.addRaw({ fromId: task.id, toId: other.id });
  assert.equal(edge.from_id, task.id);
  assert.equal(edge.to_id, other.id);
  assert.equal(edge.kind, "depends_on");
  assert.equal(edge.from_kind, "task");
  assert.equal(edge.to_kind, "task");
  assert.ok(edge.created_at > 0);

  store.db.prepare("UPDATE item_edges SET created_at=? WHERE from_item_id=? AND to_item_id=?").run(77, task.id, other.id);
  const again = store.dep.addRaw({ fromId: task.id, toId: other.id });
  assert.equal(again.created_at, 77);
  assert.equal(store.dep.all().length, 1);

  const cross = store.dep.addRaw({ fromId: task.id, toId: story.id });
  assert.equal(cross.from_kind, "task");
  assert.equal(cross.to_kind, "story");
});

test("dep.get returns null when no edge connects the items", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = secondTask(store, story);

  assert.equal(store.dep.get(task.id, other.id), null);
  assert.equal(store.dep.get("missing", other.id), null);
});

test("dep.remove deletes only the requested edge and reports whether it existed", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const a = secondTask(store, story, "a");
  const b = secondTask(store, story, "b");
  store.dep.addRaw({ fromId: task.id, toId: a.id });
  store.dep.addRaw({ fromId: task.id, toId: b.id });
  store.dep.addRaw({ fromId: a.id, toId: b.id });

  assert.equal(store.dep.remove({ fromId: task.id, toId: a.id }), true);
  assert.equal(store.dep.get(task.id, a.id), null);
  assert.equal(store.dep.remove({ fromId: task.id, toId: a.id }), false);
  assert.ok(store.dep.get(task.id, b.id));
  assert.ok(store.dep.get(a.id, b.id));
  assert.equal(store.dep.all().length, 2);
});

test("dep.listOutgoing and listIncoming return mapped edges for each direction", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const a = secondTask(store, story, "a");
  const b = secondTask(store, story, "b");
  store.dep.addRaw({ fromId: task.id, toId: a.id });
  store.dep.addRaw({ fromId: task.id, toId: b.id });
  store.dep.addRaw({ fromId: a.id, toId: b.id });

  const outgoing = store.dep.listOutgoing(task.id);
  assert.deepEqual(new Set(outgoing.map((e) => e.to_id)), new Set([a.id, b.id]));
  for (const e of outgoing) {
    assert.equal(e.from_id, task.id);
    assert.equal(e.from_kind, "task");
    assert.equal(e.to_kind, "task");
    assert.equal(e.kind, "depends_on");
  }

  const incoming = store.dep.listIncoming(b.id);
  assert.deepEqual(new Set(incoming.map((e) => e.from_id)), new Set([task.id, a.id]));
  for (const e of incoming) {
    assert.equal(e.to_id, b.id);
    assert.ok("from_kind" in e);
    assert.ok("to_kind" in e);
  }

  assert.deepEqual(store.dep.listOutgoing(b.id), []);
  assert.deepEqual(store.dep.listIncoming(task.id), []);
});

test("dep.all returns the raw item_edges rows", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = secondTask(store, story);
  store.dep.addRaw({ fromId: task.id, toId: other.id });

  const rows = store.dep.all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].from_item_id, task.id);
  assert.equal(rows[0].to_item_id, other.id);
  assert.equal(rows[0].kind, "depends_on");
});
