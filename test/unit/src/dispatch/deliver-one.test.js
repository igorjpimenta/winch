import test from "node:test";
import assert from "node:assert/strict";
import { deliverOne } from "../../../../src/dispatch/deliver-one.js";

function stubStore({ endpoint = null, running = false, owner } = {}) {
  const calls = { markDead: [], recordAttempt: [], cancelForAttempt: [], defer: [], markDelivered: [] };
  return {
    calls,
    webhook: { get: () => endpoint },
    delivery: {
      markDead: (id, arg) => calls.markDead.push(arg.error),
      recordAttempt: (arg) => calls.recordAttempt.push(arg.status),
      cancelForAttempt: (id, no) => calls.cancelForAttempt.push(no),
      defer: (id, arg) => calls.deferred = arg.nextAt,
      isRunning: () => running,
      runningCount: () => 0,
      markDelivered: (id, arg) => calls.markDelivered.push(arg.status),
    },
    item: { get: () => ({ capabilities: [] }) },
  };
}

const config = { dispatchDeliveryLeaseMs: 1000, dispatchWakeMax: 8 };

test("deliverOne marks a disabled consumer dead without posting", () => {
  const store = stubStore({ endpoint: null });
  const delivery = { id: "d1", consumer_id: "c1", admission_id: "a1", attempt_no: 0, attempts: 0 };
  const row = { active_consumer_id: "c1", item_id: "i1", lease_epoch: 0 };
  const result = deliverOne(store, delivery, row, { config, at: 0 });
  return result.then((r) => {
    assert.equal(r.ok, false);
    assert.equal(r.error, "consumer disabled");
    assert.deepEqual(store.calls.markDead, ["consumer disabled"]);
    assert.deepEqual(store.calls.recordAttempt, ["dead"]);
  });
});

test("deliverOne cancels a wake whose admission is already running", async () => {
  const store = stubStore({ endpoint: { id: "c1", state: "active", url: "http://x" }, running: true });
  const delivery = { id: "d1", consumer_id: "c1", admission_id: "a1", attempt_no: 1, attempts: 0 };
  const row = { active_consumer_id: "c1", item_id: "i1", lease_epoch: 0 };
  const result = await deliverOne(store, delivery, row, { config, at: 0 });
  assert.equal(result.error, "admission running");
  assert.deepEqual(store.calls.cancelForAttempt, [1]);
});

test("deliverOne refuses a non-owner delivery", async () => {
  const store = stubStore({ endpoint: { id: "c1", state: "active", url: "http://x" } });
  const delivery = { id: "d1", consumer_id: "c1", admission_id: "a1", attempt_no: 0, attempts: 0 };
  const row = { active_consumer_id: "c2", item_id: "i1", lease_epoch: 0 };
  const result = await deliverOne(store, delivery, row, { config, at: 0 });
  assert.equal(result.error, "not the attempt owner");
  assert.deepEqual(store.calls.markDead, ["not the attempt owner"]);
});
