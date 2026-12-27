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

function seedPendingDelivery(store) {
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);
  const row = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c1", at: 100 });
  return { admissionId, row };
}

test("delivery.ensure creates one pending row per grain and coalesces eventId", (t) => {
  const store = makeStore(t);
  const { admissionId, row } = seedPendingDelivery(store);

  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 0);
  assert.equal(row.next_at, 100);
  assert.equal(row.created_at, 100);
  assert.equal(row.updated_at, 100);
  assert.equal(row.event_id, null);

  store.delivery.markRetry(row.id, { status: 500, error: "boom", nextAt: 500, at: 120 });
  const updated = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c1", eventId: "ev1", at: 999 });
  assert.equal(updated.id, row.id);
  assert.equal(updated.status, "pending");
  assert.equal(updated.attempts, 1);
  assert.equal(updated.next_at, 500);
  assert.equal(updated.created_at, 100);
  assert.equal(updated.updated_at, 120);
  assert.equal(updated.event_id, "ev1");

  const kept = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c1", eventId: "ev2", at: 1000 });
  assert.equal(kept.event_id, "ev1");
  const count = store.db.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").get().n;
  assert.equal(count, 1);

  const withEvent = store.delivery.ensure({ admissionId, attemptNo: 2, consumerId: "c1", eventId: "ev0", at: 100 });
  assert.equal(withEvent.event_id, "ev0");
  assert.equal(store.delivery.ensure({ admissionId, attemptNo: 2, consumerId: "c1", eventId: "ev9" }).event_id, "ev0");
});

test("delivery.list filters and orders by next_at then id", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const a1 = admit(store, task, "h1");
  const a2 = admit(store, task, "h2");

  const r1 = store.delivery.ensure({ admissionId: a1, attemptNo: 1, consumerId: "c1", at: 200 });
  const r2 = store.delivery.ensure({ admissionId: a1, attemptNo: 2, consumerId: "c1", at: 100 });
  const r3 = store.delivery.ensure({ admissionId: a1, attemptNo: 1, consumerId: "c2", at: 150 });
  const r4 = store.delivery.ensure({ admissionId: a2, attemptNo: 1, consumerId: "c1", at: 300 });
  store.delivery.markDelivered(r2.id, { status: 202, at: 110 });

  assert.deepEqual(store.delivery.list().map((r) => r.id), [r2.id, r3.id, r1.id, r4.id]);
  assert.deepEqual(store.delivery.list({ admissionId: a1 }).map((r) => r.id), [r2.id, r3.id, r1.id]);
  assert.deepEqual(store.delivery.list({ attemptNo: 1 }).map((r) => r.id), [r3.id, r1.id, r4.id]);
  assert.deepEqual(store.delivery.list({ consumerId: "c2" }).map((r) => r.id), [r3.id]);
  assert.deepEqual(store.delivery.list({ status: "delivered" }).map((r) => r.id), [r2.id]);
  assert.deepEqual(store.delivery.list({ dueAt: 150 }).map((r) => r.id), [r2.id, r3.id]);
  assert.deepEqual(store.delivery.list({ limit: 2 }).map((r) => r.id), [r2.id, r3.id]);
  assert.deepEqual(
    store.delivery.list({ admissionId: a1, attemptNo: 1, consumerId: "c1", status: "pending" }).map((r) => r.id),
    [r1.id],
  );
  assert.deepEqual(store.delivery.due(200).map((r) => r.id), [r3.id, r1.id]);
  assert.deepEqual(store.delivery.due(200, 1).map((r) => r.id), [r3.id]);
});

test("delivery.claimDue claims only due pending rows and respects admission and limit", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const a1 = admit(store, task, "h1");
  const a2 = admit(store, task, "h2");

  const r1 = store.delivery.ensure({ admissionId: a1, attemptNo: 1, consumerId: "c1", at: 100 });
  const r2 = store.delivery.ensure({ admissionId: a2, attemptNo: 1, consumerId: "c1", at: 150 });
  const r3 = store.delivery.ensure({ admissionId: a1, attemptNo: 1, consumerId: "c2", at: 200 });
  const future = store.delivery.ensure({ admissionId: a1, attemptNo: 2, consumerId: "c1", at: 900 });
  const delivered = store.delivery.ensure({ admissionId: a1, attemptNo: 3, consumerId: "c1", at: 50 });
  store.delivery.markDelivered(delivered.id, { status: 200, at: 60 });

  const limited = store.delivery.claimDue({ at: 300, limit: 2 });
  assert.deepEqual(limited.map((r) => r.id), [r1.id, r2.id]);
  for (const row of limited) {
    assert.equal(row.status, "delivering");
    assert.equal(row.updated_at, 300);
  }
  assert.equal(store.db.prepare("SELECT status FROM webhook_deliveries WHERE id=?").get(r1.id).status, "delivering");
  assert.deepEqual(store.delivery.claimDue({ at: 300, limit: 2 }).map((r) => r.id), [r3.id]);
  assert.deepEqual(store.delivery.claimDue({ at: 300 }), []);

  const scoped = store.delivery.ensure({ admissionId: a2, attemptNo: 2, consumerId: "c1", at: 100 });
  const claimedScoped = store.delivery.claimDue({ at: 300, admissionId: a2 });
  assert.deepEqual(claimedScoped.map((r) => r.id), [scoped.id]);
  assert.equal(store.db.prepare("SELECT status FROM webhook_deliveries WHERE id=?").get(future.id).status, "pending");
});

test("delivery.releaseStale returns stale delivering rows to pending without touching fresh ones", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const a1 = admit(store, task, "h1");
  const a2 = admit(store, task, "h2");

  const stale = store.delivery.ensure({ admissionId: a1, attemptNo: 1, consumerId: "c1", at: 100 });
  const boundary = store.delivery.ensure({ admissionId: a2, attemptNo: 1, consumerId: "c1", at: 200 });
  store.delivery.claimDue({ at: 100, admissionId: a1 });
  store.delivery.claimDue({ at: 200, admissionId: a2 });
  const pending = store.delivery.ensure({ admissionId: a1, attemptNo: 2, consumerId: "c1", at: 50 });

  const changes = store.delivery.releaseStale({ before: 200, at: 400 });
  assert.equal(changes, 1);
  const released = store.delivery.get(stale.id);
  assert.equal(released.status, "pending");
  assert.equal(released.next_at, 400);
  assert.equal(released.updated_at, 400);
  const untouched = store.delivery.get(boundary.id);
  assert.equal(untouched.status, "delivering");
  assert.equal(untouched.updated_at, 200);
  assert.equal(store.delivery.get(pending.id).updated_at, 50);
});

function seedConsumers(store) {
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);
  const c1 = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c1", at: 100 });
  const c2 = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c2", at: 200 });
  const otherAttempt = store.delivery.ensure({ admissionId, attemptNo: 2, consumerId: "c1", at: 50 });
  return { a1: admissionId, c1, c2, otherAttempt };
}

function recordAttempts(store, deliveryId) {
  store.delivery.recordAttempt({
    deliveryId,
    attemptNo: 1,
    status: "failed",
    responseStatus: 500,
    error: "timeout",
    at: 110,
  });
  store.delivery.recordAttempt({ deliveryId, attemptNo: 2, status: "ok", at: 120 });
}

test("delivery.recordAttempt stores attempts and attempt queries split pending from all", (t) => {
  const store = makeStore(t);
  const { a1, c1, c2, otherAttempt } = seedConsumers(store);

  recordAttempts(store, c1.id);

  const attempts = store.db.prepare("SELECT * FROM webhook_delivery_attempts ORDER BY id").all();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].delivery_id, c1.id);
  assert.equal(attempts[0].status, "failed");
  assert.equal(attempts[0].response_status, 500);
  assert.equal(attempts[0].error, "timeout");
  assert.equal(attempts[0].created_at, 110);
  assert.equal(attempts[1].response_status, null);
  assert.equal(attempts[1].error, null);

  assert.deepEqual(store.delivery.pendingForAttempt(a1, 1).map((r) => r.id), [c1.id, c2.id]);
  assert.deepEqual(store.delivery.allForAttempt(a1, 1).map((r) => r.id), [c1.id, c2.id]);
  store.delivery.markDelivered(c1.id, { status: 202, at: 130 });
  assert.deepEqual(store.delivery.pendingForAttempt(a1, 1).map((r) => r.id), [c2.id]);
  assert.deepEqual(store.delivery.allForAttempt(a1, 1).map((r) => r.id), [c1.id, c2.id]);
  assert.deepEqual(store.delivery.allForAttempt(a1, 2).map((r) => r.id), [otherAttempt.id]);
});

test("delivery.markDelivered clears the last error and increments attempts", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);

  const row = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c1", at: 100 });
  const retried = store.delivery.markRetry(row.id, { status: 503, error: "busy", nextAt: 150, at: 120 });
  assert.equal(retried.status, "pending");
  assert.equal(retried.attempts, 1);
  assert.equal(retried.last_status, 503);
  assert.equal(retried.last_error, "busy");
  assert.equal(retried.next_at, 150);
  assert.equal(retried.updated_at, 120);

  const delivered = store.delivery.markDelivered(row.id, { status: 202, at: 130 });
  assert.equal(delivered.status, "delivered");
  assert.equal(delivered.attempts, 2);
  assert.equal(delivered.last_status, 202);
  assert.equal(delivered.last_error, null);
  assert.equal(delivered.delivered_at, 130);
  assert.equal(delivered.updated_at, 130);
});

test("delivery.markRunning hands off without counting an HTTP attempt and blocks resurrection", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);

  const running = store.delivery.markRunning({ admissionId, attemptNo: 1, consumerId: "c1", at: 500 });
  assert.equal(running.status, "delivered");
  assert.equal(running.attempts, 0);
  assert.equal(running.delivered_at, 500);
  assert.equal(running.settled_at, null);
  assert.equal(running.updated_at, 500);

  store.delivery.settle({ admissionId, attemptNo: 1, consumerId: "c1", at: 550 });
  store.delivery.markDead(running.id, { status: 410, error: "gone", at: 600 });
  const dead = store.delivery.get(running.id);
  assert.equal(dead.status, "dead");
  assert.equal(dead.attempts, 1);
  assert.equal(dead.last_status, 410);
  assert.equal(dead.last_error, "gone");
  assert.equal(dead.dead_at, 600);

  const after = store.delivery.markRunning({ admissionId, attemptNo: 1, consumerId: "c1", at: 700 });
  assert.equal(after.status, "dead");
  assert.equal(after.delivered_at, 500);
  assert.equal(after.dead_at, 600);
});

test("delivery.settle settles delivered rows filtered by attempt and consumer", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const a1 = admit(store, task, "h1");
  const a2 = admit(store, task, "h2");

  const d1 = store.delivery.ensure({ admissionId: a1, attemptNo: 1, consumerId: "c1", at: 100 });
  const d2 = store.delivery.ensure({ admissionId: a1, attemptNo: 1, consumerId: "c2", at: 100 });
  const d3 = store.delivery.ensure({ admissionId: a1, attemptNo: 2, consumerId: "c1", at: 100 });
  const pending = store.delivery.ensure({ admissionId: a2, attemptNo: 1, consumerId: "c1", at: 100 });
  store.delivery.markRunning({ admissionId: a1, attemptNo: 1, consumerId: "c1", at: 100 });
  store.delivery.markRunning({ admissionId: a1, attemptNo: 1, consumerId: "c2", at: 100 });
  store.delivery.markRunning({ admissionId: a1, attemptNo: 2, consumerId: "c1", at: 100 });

  assert.equal(store.delivery.settle({ admissionId: a1, attemptNo: 1, consumerId: "c1", at: 200 }), 1);
  assert.equal(store.delivery.get(d1.id).settled_at, 200);
  assert.equal(store.delivery.get(d2.id).settled_at, null);
  assert.equal(store.delivery.get(d3.id).settled_at, null);

  assert.equal(store.delivery.settle({ admissionId: a1, attemptNo: 2, at: 250 }), 1);
  assert.equal(store.delivery.get(d3.id).settled_at, 250);
  assert.equal(store.delivery.get(d2.id).settled_at, null);

  assert.equal(store.delivery.settle({ admissionId: a1, consumerId: "c2", at: 300 }), 1);
  assert.equal(store.delivery.get(d2.id).settled_at, 300);
  assert.equal(store.delivery.settle({ admissionId: a2, at: 300 }), 0);
  assert.equal(store.delivery.get(pending.id).settled_at, null);
  assert.equal(store.delivery.settle({ admissionId: "missing", at: 300 }), 0);
});

test("delivery.settleOrphans marks only handed-off rows past their lease as dead", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const a1 = admit(store, task, "h1");
  const a2 = admit(store, task, "h2");
  const a3 = admit(store, task, "h3");

  const orphan = store.delivery.ensure({ admissionId: a1, attemptNo: 1, consumerId: "c1", at: 100 });
  const fresh = store.delivery.ensure({ admissionId: a2, attemptNo: 1, consumerId: "c1", at: 200 });
  const settled = store.delivery.ensure({ admissionId: a3, attemptNo: 1, consumerId: "c1", at: 100 });
  store.delivery.markDelivered(orphan.id, { status: 200, at: 100 });
  store.delivery.markDelivered(fresh.id, { status: 200, at: 200 });
  store.delivery.markRunning({ admissionId: a3, attemptNo: 1, consumerId: "c1", at: 100 });
  store.delivery.settle({ admissionId: a3, attemptNo: 1, consumerId: "c1", at: 150 });

  const changes = store.delivery.settleOrphans({ before: 150, at: 400 });
  assert.equal(changes, 1);
  const dead = store.delivery.get(orphan.id);
  assert.equal(dead.status, "dead");
  assert.equal(dead.settled_at, 400);
  assert.equal(dead.updated_at, 400);
  assert.equal(store.delivery.get(fresh.id).status, "delivered");
  assert.equal(store.delivery.get(fresh.id).settled_at, null);
  assert.equal(store.delivery.get(settled.id).status, "delivered");
  assert.equal(store.delivery.get(settled.id).settled_at, 150);
  assert.equal(store.delivery.settleOrphans({ before: 500, at: 600 }), 1);
  assert.equal(store.delivery.get(fresh.id).status, "dead");
});

function seedRunningDeliveries(store) {
  const { story, task } = seedHierarchy(store);
  const task2 = store.task.create({
    storyId: story.id,
    title: "task2",
    status: "ready",
    assigned: "agent-a",
    assigneeHarness: "system",
  });
  const a1 = admit(store, task, "h1");
  const a2 = admit(store, task2, "h1");
  store.delivery.markRunning({ admissionId: a1, attemptNo: 1, consumerId: "c1", at: 100 });
  store.delivery.markRunning({ admissionId: a1, attemptNo: 2, consumerId: "c1", at: 200 });
  store.delivery.markRunning({ admissionId: a1, attemptNo: 1, consumerId: "c2", at: 300 });
  store.delivery.markRunning({ admissionId: a2, attemptNo: 1, consumerId: "c1", at: 400 });
  return { task, task2, a1, a2 };
}

test("delivery running queries count distinct admissions within the lease window", (t) => {
  const store = makeStore(t);
  const { task, task2, a1, a2 } = seedRunningDeliveries(store);

  assert.deepEqual(new Set(store.delivery.liveItemIds()), new Set([task.id, task2.id]));
  assert.deepEqual(store.delivery.liveItemIds({ after: 400 }), [task2.id]);
  assert.deepEqual(store.delivery.liveItemIds({ after: 401 }), []);
  assert.equal(store.delivery.runningCount("c1"), 2);
  assert.equal(store.delivery.runningCount("c1", { after: 350 }), 1);
  assert.equal(store.delivery.runningCount("c2"), 1);
  assert.equal(store.delivery.runningCount("c2", { after: 301 }), 0);
  assert.deepEqual(store.delivery.runningAdmissionIds(), new Set([a1, a2]));
  assert.deepEqual(store.delivery.runningAdmissionIds({ consumerId: "c2" }), new Set([a1]));
  assert.deepEqual(store.delivery.runningAdmissionIds({ after: 350 }), new Set([a2]));
  assert.equal(store.delivery.isRunning(a1), true);
  assert.equal(store.delivery.isRunning(a1, { consumerId: "c2" }), true);
  assert.equal(store.delivery.isRunning(a1, { consumerId: "c1", after: 250 }), false);
  assert.equal(store.delivery.isRunning(a1, { after: 401 }), false);

  store.delivery.settle({ admissionId: a2, attemptNo: 1, consumerId: "c1", at: 500 });
  assert.equal(store.delivery.isRunning(a2), false);
  assert.deepEqual(store.delivery.liveItemIds(), [task.id]);
  assert.equal(store.delivery.runningCount("c1"), 1);
});

test("delivery.defer returns a delivering row to pending and no-ops otherwise", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);
  const row = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c1", at: 100 });

  const unchanged = store.delivery.defer(row.id, { nextAt: 500, at: 110 });
  assert.equal(unchanged.status, "pending");
  assert.equal(unchanged.next_at, 100);
  assert.equal(unchanged.updated_at, 100);

  store.delivery.claimDue({ at: 120, admissionId });
  const deferred = store.delivery.defer(row.id, { nextAt: 500, at: 130 });
  assert.equal(deferred.status, "pending");
  assert.equal(deferred.next_at, 500);
  assert.equal(deferred.updated_at, 130);
  assert.equal(deferred.attempts, 0);
  assert.equal(store.delivery.defer("9999", { nextAt: 600 }), null);
});

test("delivery.markDead and markRetry coerce errors to strings and bump attempts", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);
  const r1 = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c1", at: 100 });
  const r2 = store.delivery.ensure({ admissionId, attemptNo: 2, consumerId: "c1", at: 100 });

  const retry = store.delivery.markRetry(r1.id, { status: 502, error: 42, nextAt: 700, at: 150 });
  assert.equal(retry.attempts, 1);
  assert.equal(retry.last_status, 502);
  assert.equal(retry.last_error, "42");
  assert.equal(retry.next_at, 700);
  assert.equal(retry.updated_at, 150);

  const dead = store.delivery.markDead(r2.id, { status: 404, error: new Error("gone"), at: 200 });
  assert.equal(dead.status, "dead");
  assert.equal(dead.attempts, 1);
  assert.equal(dead.last_status, 404);
  assert.equal(dead.last_error, "Error: gone");
  assert.equal(dead.dead_at, 200);
  assert.equal(dead.updated_at, 200);

  const nullErr = store.delivery.markDead(r2.id, { at: 250 });
  assert.equal(nullErr.attempts, 2);
  assert.equal(nullErr.last_status, null);
  assert.equal(nullErr.last_error, null);
  assert.equal(store.delivery.markRetry("9999", { nextAt: 1 }), null);
});

test("delivery.cancelForAttempt cancels pending and delivering rows of one attempt only", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);

  const pending = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c1", at: 100 });
  const delivering = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c2", at: 100 });
  const delivered = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c3", at: 100 });
  store.delivery.claimDue({ at: 100 });
  store.delivery.markRunning({ admissionId, attemptNo: 1, consumerId: "c3", at: 110 });
  const otherAttempt = store.delivery.ensure({ admissionId, attemptNo: 2, consumerId: "c1", at: 100 });

  store.delivery.cancelForAttempt(admissionId, 1, { at: 900 });
  assert.equal(store.delivery.get(pending.id).status, "cancelled");
  assert.equal(store.delivery.get(pending.id).updated_at, 900);
  assert.equal(store.delivery.get(delivering.id).status, "cancelled");
  assert.equal(store.delivery.get(delivered.id).status, "delivered");
  assert.equal(store.delivery.get(otherAttempt.id).status, "pending");
});

test("delivery.resetForConsumer resets delivery and dead rows to pending", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const admissionId = admit(store, task);

  const delivered = store.delivery.ensure({ admissionId, attemptNo: 1, consumerId: "c1", at: 100 });
  store.delivery.markRunning({ admissionId, attemptNo: 1, consumerId: "c1", at: 100 });
  store.delivery.settle({ admissionId, attemptNo: 1, consumerId: "c1", at: 150 });

  const reset = store.delivery.resetForConsumer(admissionId, 1, "c1", { at: 300 });
  assert.equal(reset.status, "pending");
  assert.equal(reset.next_at, 300);
  assert.equal(reset.delivered_at, null);
  assert.equal(reset.settled_at, null);
  assert.equal(reset.dead_at, null);
  assert.equal(reset.updated_at, 300);
  assert.equal(reset.attempts, 0);

  const dead = store.delivery.ensure({ admissionId, attemptNo: 2, consumerId: "c1", at: 100 });
  store.delivery.markDead(dead.id, { status: 500, error: "x", at: 110 });
  const revived = store.delivery.resetForConsumer(admissionId, 2, "c1", { at: 400 });
  assert.equal(revived.status, "pending");
  assert.equal(revived.dead_at, null);
  assert.equal(revived.next_at, 400);
  assert.equal(store.delivery.resetForConsumer(admissionId, 9, "c1"), null);
  assert.equal(store.delivery.resetForConsumer(admissionId, 1, "other", { at: 1 }), null);
});
