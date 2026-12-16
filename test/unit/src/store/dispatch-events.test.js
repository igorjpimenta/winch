import test from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy } from "./_helpers.js";

function admit(store, task, harness = "h1") {
  return store.admission.enqueue({
    kind: "task",
    itemId: task.id,
    harness,
    agentId: "agent-a",
  }).id;
}

test("dispatchEvent.ensure creates a stable id and parses payload on read", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);

  const row = store.dispatchEvent.ensure({
    admissionId,
    attemptNo: 2,
    itemId: task.id,
    sourceEventId: 42,
    payload: { wake: "task", n: 1 },
    at: 1234,
  });

  assert.equal(row.id, `${admissionId}:2`);
  assert.equal(row.admission_id, admissionId);
  assert.equal(row.attempt_no, 2);
  assert.equal(row.item_id, task.id);
  assert.equal(row.source_event_id, 42);
  assert.equal(row.created_at, 1234);
  assert.equal(row.published_at, null);
  assert.deepEqual(row.payload_json, { wake: "task", n: 1 });

  const raw = store.db.prepare("SELECT payload_json FROM dispatch_events WHERE id=?").get(row.id);
  assert.equal(raw.payload_json, JSON.stringify({ wake: "task", n: 1 }));

  assert.deepEqual(store.dispatchEvent.get({ admissionId, attemptNo: 2 }), row);
});

test("dispatchEvent.ensure defaults payload to an object and fields to null", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);

  const row = store.dispatchEvent.ensure({ admissionId, attemptNo: 1, itemId: task.id, at: 10 });
  assert.equal(row.source_event_id, null);
  assert.equal(row.created_at, 10);
  assert.deepEqual(row.payload_json, {});
});

test("dispatchEvent.ensure conflict keeps the first row", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = store.task.create({ storyId: story.id, title: "other" });
  const admissionId = admit(store, task);

  const first = store.dispatchEvent.ensure({
    admissionId,
    attemptNo: 1,
    itemId: task.id,
    payload: { first: true },
    at: 100,
  });
  const second = store.dispatchEvent.ensure({
    admissionId,
    attemptNo: 1,
    itemId: other.id,
    sourceEventId: 99,
    payload: { second: true },
    at: 200,
  });

  assert.equal(second.id, first.id);
  assert.equal(second.item_id, task.id);
  assert.equal(second.created_at, 100);
  assert.deepEqual(second.payload_json, { first: true });

  const count = store.db.prepare("SELECT COUNT(*) AS n FROM dispatch_events WHERE admission_id=? AND attempt_no=?").get(admissionId, 1).n;
  assert.equal(count, 1);
});

test("dispatchEvent.get returns null for a missing attempt and {} for corrupt payload", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);

  assert.equal(store.dispatchEvent.get({ admissionId, attemptNo: 9 }), null);
  store.dispatchEvent.ensure({ admissionId, attemptNo: 1, itemId: task.id, payload: { ok: 1 } });
  store.db.prepare("UPDATE dispatch_events SET payload_json=? WHERE admission_id=? AND attempt_no=?").run("{bad", admissionId, 1);

  const row = store.dispatchEvent.get({ admissionId, attemptNo: 1 });
  assert.deepEqual(row.payload_json, {});
});

test("dispatchEvent.markPublished stamps once and returns the current row", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);
  store.dispatchEvent.ensure({ admissionId, attemptNo: 1, itemId: task.id, payload: { ok: 1 } });

  const published = store.dispatchEvent.markPublished({ admissionId, attemptNo: 1, at: 500 });
  assert.equal(published.published_at, 500);
  assert.deepEqual(published.payload_json, { ok: 1 });

  const again = store.dispatchEvent.markPublished({ admissionId, attemptNo: 1, at: 900 });
  assert.equal(again.published_at, 500);
  assert.equal(store.dispatchEvent.markPublished({ admissionId, attemptNo: 2, at: 900 }), null);
});
