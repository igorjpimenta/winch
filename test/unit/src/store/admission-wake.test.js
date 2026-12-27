// Mirror for admission-wake.js: wake expiry (offer TTL, planner one-shot,
// max attempts, backoff requeue) and lease acceptance go through the same
// wake api that admission.js wires in.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { toEventMessage } from "../../../../src/dispatch/envelope.js";
import { observe } from "../../../../src/dispatch/core.js";

let dir, store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-adm-wake-"));
  store = createStore({
    dbPath: path.join(dir, "store.sqlite"),
    config: { dispatchOfferMs: 50, dispatchOfferMaxAttempts: 2 },
  });
  store.capability.set("workspace", { enabled: false });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function observeItem(item, kind) {
  const row = store.db.prepare(
    "SELECT * FROM item_events WHERE item_id=? AND kind=? ORDER BY id DESC LIMIT 1",
  ).get(item.id, kind);
  assert.ok(row, `expected a ${kind} event`);
  observe(store, toEventMessage(store, row));
}

function taskWake() {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title: "T", status: "backlog" });
  store.task.assign({ id: task.id, agentId: "worker", harness: "test", actor: "test" });
  observeItem(task, "task.assigned");
  return task;
}

function storyWake() {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S" });
  // A planner wake: the queue row carries a planner kind (story/append/review).
  const row = store.admission.enqueue({
    kind: "story", itemId: story.id, harness: "planner", agentId: "planner-agent",
  });
  assert.equal(row.kind, "story");
  return row;
}

test("expire parks an unaccepted offer back to expired after max attempts", () => {
  taskWake();
  const queued = store.admission.queued("test")[0];
  assert.ok(queued);
  assert.ok(store.admission.markOffered(queued.id, Date.now()), "the first offer wins the race");
  store.admission.expire({
    at: Date.now() + 1000,
    offerMs: 50, baseBackoffMs: 10, maxBackoffMs: 1000,
    maxAttempts: 2,
  });
  const after = store.admission.get(queued.id);
  assert.equal(after.status, "expired");
  assert.equal(after.offers, 1);
});

test("acceptWake rejects a stale attempt and accepts a live planner wake", () => {
  storyWake();
  const queued = store.admission.queued("planner")[0];
  assert.equal(queued.kind, "story");
  const offered = store.admission.markOffered(queued.id, Date.now());
  assert.equal(offered.attempt_no, 1);
  assert.deepEqual(store.admission.acceptWake({
    id: queued.id, attemptNo: 99, consumerId: "c1", leaseEpoch: 0, at: Date.now(),
  }), { error: "not_live" });
  const accepted = store.admission.acceptWake({
    id: queued.id, attemptNo: 1, consumerId: "c1", leaseEpoch: 0, at: Date.now(),
  });
  assert.equal(accepted.error, undefined);
  assert.equal(accepted.attemptNo, 1);
  assert.equal(accepted.leaseEpoch, 1);
  assert.equal(store.admission.get(queued.id).status, "accepted");
  // a second consumer cannot steal the lease
  assert.deepEqual(store.admission.acceptWake({
    id: queued.id, attemptNo: 1, consumerId: "c2", leaseEpoch: 1, at: Date.now(),
  }), { error: "stale_lease" });
});

test("expire marks a planner wake with an accepted lease as done", () => {
  storyWake();
  const queued = store.admission.queued("planner")[0];
  store.admission.markOffered(queued.id, Date.now());
  store.admission.acceptWake({ id: queued.id, attemptNo: 1, consumerId: "c1", leaseEpoch: 0, at: Date.now() });
  store.admission.expire({
    at: Date.now() + 1000,
    offerMs: 50, baseBackoffMs: 10, maxBackoffMs: 1000,
    maxAttempts: 3,
  });
  assert.equal(store.admission.get(queued.id).status, "done");
});
