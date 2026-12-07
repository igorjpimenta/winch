// Soak: the dispatch loop driven through a burst, a lost child and a lease
// expiry, asserting the invariants the live queue is checked against — one
// hand-off per attempt, one child per attempt, and the wake window capping a
// burst. No receiver is involved: a hand-off is the start/resume row plus its
// delivery record, which is what the pump acts on.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { observe, recover } from "../../../../src/webhook/core.js";
import { toEventMessage } from "../../../../src/webhook/envelope.js";

let dir, store;
const LEASE_MS = 300000;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-soak-"));
  store = createStore({
    dbPath: path.join(dir, "store.sqlite"),
    config: {
      dispatchWakeMax: 8,
      dispatchHarnessMax: 8,
      dispatchGlobalMax: 16,
      dispatchOfferMs: 120000,
      dispatchOfferBackoffMs: 1000,
      dispatchOfferMaxBackoffMs: 2000,
      dispatchOfferMaxAttempts: 3,
      dispatchDeliveryLeaseMs: LEASE_MS,
    },
  });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function registerConsumer(id = "a") {
  store.webhook.upsert({ topic: "dispatch", id, harness: "test", instanceId: id, url: "http://127.0.0.1:9/wake", bearer: "tok" });
}

function seedReady(count) {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const tasks = [];
  for (let i = 0; i < count; i++) {
    const task = store.task.create({ storyId: story.id, title: `T${i}` });
    store.task.assign({ id: task.id, agentId: "worker", harness: "test", actor: "test" });
    store.task.update(task.id, { status: "ready", actor: "test" });
    tasks.push(task);
  }
  return tasks;
}

function liveAdmissionsPerItem() {
  return store.db.prepare(`
    SELECT item_id, COUNT(*) AS n FROM admission_queue
     WHERE ended_at IS NULL GROUP BY item_id HAVING n > 1
  `).all();
}

function claimFor(start) {
  store.task.claim({ id: start.itemId, agentId: "worker", harness: "test", session: `s-${start.itemId}`, consumerId: "a" });
}

test("a burst is handed once, a lost child resumes once, and the lease frees it again", () => {
  registerConsumer();
  seedReady(8);
  const t0 = Date.now();

  const burst = recover(store, { harness: "test", consumerId: "a", at: t0, mutate: true });
  assert.equal(burst.start.length, 8, "every slot is filled by the burst");
  assert.equal(new Set(burst.start.map((s) => s.itemId)).size, 8, "one hand-off per item");
  assert.deepEqual(liveAdmissionsPerItem(), [], "no item carries two live admissions");

  const again = recover(store, { harness: "test", consumerId: "a", at: t0 + 1000, mutate: true });
  assert.equal(again.start.length, 0, "a handed item is not handed twice");

  for (const start of burst.start) claimFor(start);

  const lost = burst.start[0];
  store.delivery.settle({ admissionId: lost.admissionId, attemptNo: lost.attemptNo, consumerId: "a", at: t0 + 2000 });
  const resumed = recover(store, { harness: "test", consumerId: "a", at: t0 + 3000, mutate: true });
  assert.deepEqual(resumed.resume.map((r) => r.task.id), [lost.itemId], "only the dead child's attempt is resumed");

  const duplicate = recover(store, { harness: "test", consumerId: "a", at: t0 + 4000, mutate: true });
  assert.equal(duplicate.resume.length, 0, "a resumed attempt is not resumed again inside the lease");

  const afterLease = recover(store, { harness: "test", consumerId: "a", at: t0 + LEASE_MS + 10000, mutate: true });
  assert.equal(afterLease.resume.length, 8, "every attempt whose child never settled is resumable after the lease");
  assert.equal(new Set(afterLease.resume.map((r) => r.task.id)).size, 8, "each attempt once");
});

test("the wake window caps a burst instead of the queue draining in one pass", () => {
  store.close();
  store = createStore({
    dbPath: path.join(dir, "window.sqlite"),
    config: { dispatchWakeMax: 2, dispatchHarnessMax: 8, dispatchGlobalMax: 16, dispatchOfferMs: 120000 },
  });
  registerConsumer();
  seedReady(3);
  const at = Date.now();
  const first = recover(store, { harness: "test", consumerId: "a", at, mutate: true });
  assert.equal(first.start.length, 2, "only the window's worth is handed");
  assert.equal(first.free, 6, "the cap is the window, not the queue");
  const second = recover(store, { harness: "test", consumerId: "a", at: at + 1000, mutate: true });
  assert.equal(second.start.length, 0, "the closed window holds the third");
});

test("an item event is what admits a task, and only once", () => {
  registerConsumer();
  const [task] = seedReady(1);
  const row = store.db.prepare("SELECT * FROM item_events WHERE item_id=? ORDER BY id DESC LIMIT 1").get(task.id);
  observe(store, toEventMessage(store, row));
  observe(store, toEventMessage(store, row));
  const live = store.db.prepare("SELECT COUNT(*) AS n FROM admission_queue WHERE item_id=? AND ended_at IS NULL").get(task.id).n;
  assert.equal(live, 1, "replaying the same event does not admit twice");
});
