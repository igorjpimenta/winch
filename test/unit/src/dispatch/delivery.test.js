import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { createStore } from "../../../../src/store/index.js";
import { toEventMessage } from "../../../../src/dispatch/envelope.js";
import { observe, tick } from "../../../../src/dispatch/core.js";
import {
  consumersFor,
  pickConsumer,
  wakePayload,
  ensureDeliveries,
  promoteStranded,
  deliverDue,
  deliverWake,
} from "../../../../src/dispatch/delivery.js";

function setup(t, config = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-delivery-"));
  const store = createStore({
    dbPath: path.join(dir, "store.sqlite"),
    config: {
      dispatchOfferMs: 50,
      dispatchOfferBackoffMs: 10,
      dispatchOfferMaxBackoffMs: 20,
      dispatchOfferMaxAttempts: 3,
      dispatchDeliveryBackoffMs: 10,
      dispatchDeliveryMaxBackoffMs: 20,
      dispatchDeliveryMaxAttempts: 3,
      dispatchDeliveryFailureThreshold: 4,
      webhookTimeoutMs: 1000,
      ...config,
    },
  });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

async function wakeReceiver(t, { statuses = [202] } = {}) {
  const rows = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const body = JSON.parse(raw);
      const status = statuses.length > 1 ? statuses.shift() : statuses[0];
      rows.push({ auth: req.headers.authorization, body, status });
      res.statusCode = status;
      res.end(JSON.stringify({ ok: status >= 200 && status < 300 }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}/wake`, rows };
}

function register(store, id, harness, url, { bearer = "tok", instanceId = id } = {}) {
  return store.webhook.upsert({
    topic: "dispatch",
    id,
    harness,
    instanceId,
    url,
    bearer,
    managed: true,
  });
}

function seedAssigned(store, { agent = "worker", harness = "test", capabilities } = {}) {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title: "T", status: "backlog", capabilities });
  store.task.assign({ id: task.id, agentId: agent, harness, actor: "test:atlas" });
  const row = store.db.prepare("SELECT * FROM item_events WHERE item_id=? ORDER BY id DESC LIMIT 1").get(task.id);
  return { task, row, msg: toEventMessage(store, row) };
}

function observeRow(store, row) {
  const msg = toEventMessage(store, row);
  observe(store, msg);
  return msg;
}

function offerFor(store, opts = {}) {
  const seeded = seedAssigned(store, opts);
  observeRow(store, seeded.row);
  const [offer] = tick(store, { reachable: [opts.harness ?? "test"] });
  return { ...seeded, offer };
}

test("consumersFor filters by harness, disabled state, and dispatch topic", (t) => {
  const { store } = setup(t);
  register(store, "a", "h1", "http://127.0.0.1:1/wake");
  register(store, "b", "h1", "http://127.0.0.1:2/wake");
  register(store, "c", "h2", "http://127.0.0.1:3/wake");
  store.webhook.recordFailure({ topic: "dispatch", id: "b", status: 500, permanent: true, at: 1 });
  store.webhook.upsert({ topic: "other", id: "d", harness: "h1", url: "http://127.0.0.1:4/wake", bearer: "tok" });

  assert.deepEqual(consumersFor(store, "h1").map((w) => w.id), ["a"]);
  assert.deepEqual(consumersFor(store, "h2").map((w) => w.id), ["c"]);
  assert.deepEqual(consumersFor(store, "*").map((w) => w.id), ["a", "c"]);
  assert.deepEqual(consumersFor(store, "missing"), []);
});

test("pickConsumer is deterministic, skips disabled rows, and returns null with no consumer", (t) => {
  const { store } = setup(t);
  assert.equal(pickConsumer(store, { harness: "h1", id: "adm-1", attempt_no: 1 }), null);

  register(store, "a", "h1", "http://127.0.0.1:1/wake");
  register(store, "b", "h1", "http://127.0.0.1:2/wake");
  register(store, "c", "h1", "http://127.0.0.1:3/wake");
  store.webhook.recordFailure({ topic: "dispatch", id: "c", status: 500, permanent: true, at: 1 });

  const row = { harness: "h1", id: "adm-1", attempt_no: 1 };
  const first = pickConsumer(store, row);
  assert.ok(first === "a" || first === "b");
  assert.equal(pickConsumer(store, row), first);
  assert.equal(pickConsumer(store, { ...row, attempt_no: undefined }), pickConsumer(store, { ...row, attempt_no: 0 }));
  assert.equal(pickConsumer(store, { harness: "h2", id: "adm-1" }), null);
});

function wakeRow() {
  return {
    id: "ADM-1",
    item_id: "TASK-1",
    attempt_no: 2,
    kind: "task",
    harness: "test",
    agent_id: "worker",
    event_id: "EV-1",
  };
}

test("wakePayload builds the wire shape with defaults and overrides", () => {
  const row = wakeRow();

  assert.deepEqual(wakePayload(row, { at: 1000 }), {
    type: "wake",
    admissionId: "ADM-1",
    itemId: "TASK-1",
    attemptNo: 2,
    kind: "task",
    harness: "test",
    agent: "worker",
    eventId: "EV-1",
    capabilities: [],
    offerExpiresAt: 121000,
    execution: "active",
    leaseEpoch: 0,
    at: 1000,
  });

  const custom = wakePayload({ ...row, attempt_no: undefined, event_id: undefined }, {
    at: 2000, offerMs: 500, execution: "resume", leaseEpoch: 3, capabilities: ["workspace"],
  });
  assert.equal(custom.attemptNo, null);
  assert.equal(custom.eventId, null);
  assert.equal(custom.offerExpiresAt, 2500);
  assert.equal(custom.execution, "resume");
  assert.equal(custom.leaseEpoch, 3);
  assert.deepEqual(custom.capabilities, ["workspace"]);
});

function ownerDeliveryCase(t) {
  const { store } = setup(t);
  register(store, "a", "test", "http://127.0.0.1:1/wake");
  const { offer } = offerFor(store);
  return { store, offer };
}

function assertWakeEventStored(store, offer, deliveries, at) {
  const event = store.dispatchEvent.get({ admissionId: offer.id, attemptNo: offer.attempt_no });
  assert.ok(event);
  assert.equal(deliveries[0].event_id, event.id);
  assert.equal(event.item_id, offer.item_id);
  assert.equal(event.payload_json.admissionId, offer.id);
  assert.equal(event.payload_json.attemptNo, offer.attempt_no);
  assert.equal(event.payload_json.execution, "active");
  assert.equal(event.payload_json.leaseEpoch, offer.lease_epoch ?? 0);
  assert.deepEqual(event.payload_json.capabilities, ["workspace"]);
  assert.equal(event.payload_json.offerExpiresAt, at + 120000);
  return event;
}

test("ensureDeliveries only queues the attempt owner and is idempotent", (t) => {
  const { store, offer } = ownerDeliveryCase(t);

  assert.deepEqual(ensureDeliveries(store, { ...offer, active_consumer_id: null }), []);
  assert.deepEqual(ensureDeliveries(store, { ...offer, active_consumer_id: "gone" }), []);
  assert.equal(store.delivery.allForAttempt(offer.id, offer.attempt_no).length, 0);

  const at = Date.now();
  const owners = ensureDeliveries(store, offer, { at });
  assert.deepEqual(owners.map((w) => w.id), ["a"]);

  const deliveries = store.delivery.allForAttempt(offer.id, offer.attempt_no);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].consumer_id, "a");
  assert.equal(deliveries[0].status, "pending");
  assert.equal(deliveries[0].attempts, 0);
  const event = assertWakeEventStored(store, offer, deliveries, at);

  ensureDeliveries(store, offer, { at: at + 5 });
  assert.equal(store.delivery.allForAttempt(offer.id, offer.attempt_no).length, 1);
  assert.equal(store.dispatchEvent.get({ admissionId: offer.id, attemptNo: offer.attempt_no }).id, event.id);
});

test("promoteStranded moves an attempt to the successor when the lease expired", (t) => {
  const { store } = setup(t);
  register(store, "a", "test", "http://127.0.0.1:1/wake");
  register(store, "b", "test", "http://127.0.0.1:2/wake");
  const { offer } = offerFor(store);
  const at = Date.now();
  store.db.prepare("UPDATE admission_attempts SET active_consumer_id='a', lease_epoch=0, lease_until=? WHERE admission_id=? AND ended_at IS NULL")
    .run(at - 1, offer.id);
  ensureDeliveries(store, store.admission.get(offer.id), { at });

  promoteStranded(store, { at, config: { ...store.config, dispatchConsumerTtlMs: 1234 } });

  const attempt = store.db.prepare("SELECT * FROM admission_attempts WHERE admission_id=? AND ended_at IS NULL").get(offer.id);
  assert.equal(attempt.active_consumer_id, "b");
  assert.equal(attempt.lease_epoch, 1);
  assert.equal(attempt.lease_until, at + 1234);
  assert.equal(store.admission.get(offer.id).active_consumer_id, "b");
  const nextDelivery = store.delivery.list({ admissionId: offer.id, attemptNo: offer.attempt_no, consumerId: "b" })[0];
  assert.ok(nextDelivery);
  assert.equal(nextDelivery.status, "pending");
  assert.equal(store.delivery.list({ admissionId: offer.id, consumerId: "a" })[0].status, "pending");
});

test("promoteStranded hands a dead delivery to the successor even inside its lease", (t) => {
  const { store } = setup(t);
  register(store, "a", "test", "http://127.0.0.1:1/wake");
  register(store, "b", "test", "http://127.0.0.1:2/wake");
  const { offer } = offerFor(store);
  const at = Date.now();
  store.db.prepare("UPDATE admission_attempts SET active_consumer_id='a', lease_epoch=0, lease_until=? WHERE admission_id=? AND ended_at IS NULL")
    .run(at + 90000, offer.id);
  ensureDeliveries(store, store.admission.get(offer.id), { at });
  const dead = store.delivery.list({ admissionId: offer.id, attemptNo: offer.attempt_no, consumerId: "a" })[0];
  store.delivery.markDead(dead.id, { error: "gone", at });

  promoteStranded(store, { at, config: { ...store.config, dispatchConsumerTtlMs: 1234 } });

  const attempt = store.db.prepare("SELECT * FROM admission_attempts WHERE admission_id=? AND ended_at IS NULL").get(offer.id);
  assert.equal(attempt.active_consumer_id, "b");
  assert.equal(attempt.lease_epoch, 1);
  assert.equal(attempt.lease_until, at + 1234);
  assert.equal(store.delivery.get(dead.id).status, "dead");
  const nextDelivery = store.delivery.list({ admissionId: offer.id, attemptNo: offer.attempt_no, consumerId: "b" })[0];
  assert.ok(nextDelivery);
  assert.equal(nextDelivery.status, "pending");
});

test("promoteStranded keeps an attempt with a live lease and live delivery", (t) => {
  const { store } = setup(t);
  register(store, "a", "test", "http://127.0.0.1:1/wake");
  register(store, "b", "test", "http://127.0.0.1:2/wake");
  const { offer } = offerFor(store);
  const at = Date.now();
  store.db.prepare("UPDATE admission_attempts SET active_consumer_id='a', lease_epoch=0, lease_until=? WHERE admission_id=? AND ended_at IS NULL")
    .run(at + 90000, offer.id);
  ensureDeliveries(store, store.admission.get(offer.id), { at });

  promoteStranded(store, { at });

  const attempt = store.db.prepare("SELECT * FROM admission_attempts WHERE admission_id=? AND ended_at IS NULL").get(offer.id);
  assert.equal(attempt.active_consumer_id, "a");
  assert.equal(attempt.lease_epoch, 0);
  assert.equal(attempt.lease_until, at + 90000);
  assert.equal(store.delivery.list({ admissionId: offer.id, attemptNo: offer.attempt_no, consumerId: "b" }).length, 0);
});

test("promoteStranded leaves the attempt when no different consumer exists", (t) => {
  const { store } = setup(t);
  const webhook = register(store, "a", "test", "http://127.0.0.1:1/wake");
  const { offer } = offerFor(store);
  const at = Date.now();
  store.db.prepare("UPDATE admission_attempts SET active_consumer_id='a', lease_epoch=0, lease_until=? WHERE admission_id=? AND ended_at IS NULL")
    .run(at - 1, offer.id);
  ensureDeliveries(store, store.admission.get(offer.id), { at });
  const delivery = store.delivery.list({ admissionId: offer.id, attemptNo: offer.attempt_no, consumerId: "a" })[0];
  store.delivery.markDead(delivery.id, { error: "dead", at });

  promoteStranded(store, { at });
  let attempt = store.db.prepare("SELECT * FROM admission_attempts WHERE admission_id=? AND ended_at IS NULL").get(offer.id);
  assert.equal(attempt.active_consumer_id, "a");
  assert.equal(attempt.lease_epoch, 0);

  store.webhook.remove({ topic: "dispatch", id: webhook.id });
  promoteStranded(store, { at: at + 1000 });
  attempt = store.db.prepare("SELECT * FROM admission_attempts WHERE admission_id=? AND ended_at IS NULL").get(offer.id);
  assert.equal(attempt.active_consumer_id, "a");
  assert.equal(attempt.lease_epoch, 0);
});

test("deliverWake fails an admission when the harness has no endpoint", async (t) => {
  const { store } = setup(t);
  const warnings = [];
  const { offer } = offerFor(store, { harness: "ghost" });

  const result = await deliverWake(store, offer, { logger: { warn: (m) => warnings.push(m) } });

  assert.deepEqual(result, { ok: false, delivered: [], failed: [] });
  assert.equal(store.admission.get(offer.id).status, "expired");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no dispatch endpoint for ghost/);
});

test("deliverWake leaves the admission alone when a consumer exists but the offer has no owner", async (t) => {
  const { store } = setup(t);
  const receiver = await wakeReceiver(t);
  register(store, "a", "test", receiver.url);
  const { offer } = offerFor(store);
  store.db.prepare("UPDATE admission_queue SET status='queued' WHERE id=?").run(offer.id);
  store.db.prepare("UPDATE admission_attempts SET active_consumer_id=NULL WHERE admission_id=? AND ended_at IS NULL").run(offer.id);

  const result = await deliverWake(store, offer);

  assert.deepEqual(result, { ok: false, delivered: [], failed: [] });
  assert.equal(store.admission.get(offer.id).status, "queued");
  assert.equal(receiver.rows.length, 0);
});

async function deliverCase(t, statuses, config = {}) {
  const { store } = setup(t, config);
  const receiver = await wakeReceiver(t, statuses ? { statuses } : {});
  register(store, "a", "test", receiver.url);
  const { task, offer } = offerFor(store);
  return { store, receiver, task, offer, at: Date.now() };
}

test("deliverWake posts the wake, creates the workspace first, and records success", async (t) => {
  const { store, receiver, task, offer, at } = await deliverCase(t);
  const result = await deliverWake(store, offer, { at });

  assert.equal(result.ok, true);
  assert.equal(result.delivered.length, 1);
  assert.equal(result.delivered[0].consumerId, "a");
  assert.equal(result.delivered[0].status, 202);
  assert.equal(result.delivered[0].execution, "active");
  assert.deepEqual(result.failed, []);

  assert.equal(receiver.rows.length, 1);
  assert.equal(receiver.rows[0].auth, "Bearer tok");
  const body = receiver.rows[0].body;
  assert.equal(body.type, "wake");
  assert.equal(body.admissionId, offer.id);
  assert.equal(body.itemId, task.id);
  assert.equal(body.attemptNo, offer.attempt_no);
  assert.equal(body.execution, "active");
  assert.equal(body.leaseEpoch, offer.lease_epoch ?? 0);
  assert.deepEqual(body.capabilities, ["workspace"]);
  assert.equal(existsSync(store.workspace.read(task.id).path), true);

  const delivery = store.delivery.allForAttempt(offer.id, offer.attempt_no)[0];
  assert.equal(delivery.status, "delivered");
  assert.equal(delivery.attempts, 1);
  assert.equal(store.webhook.get({ topic: "dispatch", id: "a" }).state, "active");
  assert.ok(store.dispatchEvent.get({ admissionId: offer.id, attemptNo: offer.attempt_no }).published_at);
});

test("a permanent 4xx disables the endpoint, kills the delivery, and fails the admission", async (t) => {
  const { store } = setup(t);
  const receiver = await wakeReceiver(t, { statuses: [404] });
  register(store, "a", "test", receiver.url);
  const { offer } = offerFor(store);
  const at = Date.now();

  const result = await deliverWake(store, offer, { at });

  assert.equal(result.ok, false);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].status, 404);

  const delivery = store.delivery.allForAttempt(offer.id, offer.attempt_no)[0];
  assert.equal(delivery.status, "dead");
  assert.equal(delivery.last_status, 404);
  assert.equal(delivery.attempts, 1);
  const attemptRow = store.db.prepare("SELECT status, response_status FROM webhook_delivery_attempts WHERE delivery_id=? ORDER BY id DESC LIMIT 1").get(delivery.id);
  assert.equal(attemptRow.status, "dead");
  assert.equal(attemptRow.response_status, 404);

  const endpoint = store.webhook.get({ topic: "dispatch", id: "a" });
  assert.equal(endpoint.state, "disabled");
  assert.equal(endpoint.failureCount, 1);
  assert.equal(store.admission.get(offer.id).status, "expired");
  assert.equal(store.webhook.forHarness("test").length, 0);
});

test("429 is retryable and a later 2xx clears the failure state", async (t) => {
  const { store, receiver, offer, at } = await deliverCase(t, [429, 202]);
  const first = await deliverWake(store, offer, { at });

  assert.equal(first.ok, false);
  assert.equal(first.failed[0].status, 429);
  let delivery = store.delivery.allForAttempt(offer.id, offer.attempt_no)[0];
  assert.equal(delivery.status, "pending");
  assert.equal(delivery.attempts, 1);
  assert.equal(delivery.next_at, at + 10);
  assert.equal(delivery.last_status, 429);
  let endpoint = store.webhook.get({ topic: "dispatch", id: "a" });
  assert.equal(endpoint.state, "suspect");
  assert.equal(endpoint.failureCount, 1);
  assert.equal(receiver.rows.length, 1);
  const results = await deliverDue(store, { at: at + 10 });
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].status, 202);
  delivery = store.delivery.get(delivery.id);
  assert.equal(delivery.status, "delivered");
  assert.equal(delivery.attempts, 2);
  endpoint = store.webhook.get({ topic: "dispatch", id: "a" });
  assert.equal(endpoint.state, "active");
  assert.equal(endpoint.failureCount, 0);
  assert.equal(receiver.rows.length, 2);
  assert.ok(store.dispatchEvent.get({ admissionId: offer.id, attemptNo: offer.attempt_no }).published_at);
  const statuses = store.db.prepare("SELECT status, response_status FROM webhook_delivery_attempts WHERE delivery_id=? ORDER BY id").all(delivery.id);
  assert.deepEqual(statuses.map((r) => [r.status, r.response_status]), [["retry", 429], ["delivered", 202]]);
});

test("retries back off exponentially, stop at max attempts, and disable the endpoint", async (t) => {
  const { store, receiver, offer, at } = await deliverCase(t, [500]);

  await deliverWake(store, offer, { at });
  let delivery = store.delivery.allForAttempt(offer.id, offer.attempt_no)[0];
  assert.equal(delivery.next_at, at + 10);
  assert.equal(delivery.status, "pending");
  const second = await deliverDue(store, { at: at + 10 });
  assert.equal(second.length, 1);
  assert.equal(second[0].ok, false);
  delivery = store.delivery.get(delivery.id);
  assert.equal(delivery.attempts, 2);
  assert.equal(delivery.next_at, at + 30);
  const early = await deliverDue(store, { at: at + 29 });
  assert.deepEqual(early, []);
  assert.equal(store.delivery.get(delivery.id).status, "pending");

  const third = await deliverDue(store, { at: at + 30 });
  assert.equal(third.length, 1);
  assert.equal(third[0].ok, false);
  delivery = store.delivery.get(delivery.id);
  assert.equal(delivery.status, "dead");
  assert.equal(delivery.attempts, 3);
  assert.equal(delivery.last_status, 500);
  const endpoint = store.webhook.get({ topic: "dispatch", id: "a" });
  assert.equal(endpoint.state, "disabled");
  assert.equal(endpoint.failureCount, 3);
  assert.equal(store.admission.get(offer.id).status, "expired");
  assert.equal(receiver.rows.length, 3);
});

test("deliverDue marks a delivery dead when its consumer disappears before sending", async (t) => {
  const { store } = setup(t);
  const receiver = await wakeReceiver(t);
  register(store, "a", "test", receiver.url);
  const { offer } = offerFor(store);
  const at = Date.now();
  ensureDeliveries(store, offer, { at });
  store.webhook.disable({ topic: "dispatch", id: "a", error: "gone", at });

  const results = await deliverDue(store, { at });

  assert.equal(results.length, 1);
  assert.deepEqual(results[0], { ok: false, consumerId: "a", status: 0, error: "consumer disabled" });
  const delivery = store.delivery.allForAttempt(offer.id, offer.attempt_no)[0];
  assert.equal(delivery.status, "dead");
  assert.equal(delivery.attempts, 1);
  assert.equal(delivery.last_error, "consumer disabled");
  const attemptRow = store.db.prepare("SELECT status, error FROM webhook_delivery_attempts WHERE delivery_id=? ORDER BY id DESC LIMIT 1").get(delivery.id);
  assert.equal(attemptRow.status, "dead");
  assert.equal(attemptRow.error, "consumer disabled");
  assert.equal(store.admission.get(offer.id).status, "expired");
  assert.equal(receiver.rows.length, 0);
});

test("deliverOne refuses a delivery whose admission is no longer the attempt owner", async (t) => {
  const { store } = setup(t);
  register(store, "a", "test", "http://127.0.0.1:1/wake");
  register(store, "b", "test", "http://127.0.0.1:2/wake");
  const { offer } = offerFor(store);
  const at = Date.now();
  store.db.prepare("UPDATE admission_attempts SET active_consumer_id='a', lease_until=? WHERE admission_id=? AND ended_at IS NULL")
    .run(at + 90000, offer.id);
  ensureDeliveries(store, store.admission.get(offer.id), { at });
  store.db.prepare("UPDATE admission_attempts SET active_consumer_id='b', lease_until=? WHERE admission_id=? AND ended_at IS NULL")
    .run(at + 90000, offer.id);

  const results = await deliverDue(store, { at });

  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].error, "not the attempt owner");
  const delivery = store.delivery.list({ admissionId: offer.id, attemptNo: offer.attempt_no, consumerId: "a" })[0];
  assert.equal(delivery.status, "dead");
  const attemptRow = store.db.prepare("SELECT status, error FROM webhook_delivery_attempts WHERE delivery_id=? ORDER BY id DESC LIMIT 1").get(delivery.id);
  assert.equal(attemptRow.status, "cancelled");
  assert.equal(attemptRow.error, "not the attempt owner");
});

async function wakeWindowCase(t) {
  // Own store: the shared fixture's short offer TTL races a slow runner.
  const { store } = setup(t, { dispatchOfferMs: 120000 });
  const receiver = await wakeReceiver(t);
  register(store, "a", "test", receiver.url);
  const first = offerFor(store);
  const second = offerFor(store);
  const at = Date.now();
  const config = { ...store.config, dispatchWakeMax: 1 };
  return { store, receiver, first, second, at, config };
}

test("wake window full defers the second delivery until the first settles", async (t) => {
  const { store, receiver, first, second, at, config } = await wakeWindowCase(t);

  const ok = await deliverWake(store, first.offer, { at, config });
  assert.equal(ok.ok, true);
  assert.equal(receiver.rows.length, 1);

  const deferred = await deliverWake(store, second.offer, { at, config });
  assert.equal(deferred.ok, false);
  assert.equal(deferred.failed[0].error, "wake window full");
  let delivery = store.delivery.allForAttempt(second.offer.id, second.offer.attempt_no)[0];
  assert.equal(delivery.status, "pending");
  assert.equal(delivery.attempts, 0);
  assert.equal(delivery.next_at, at + 1000);
  assert.equal(receiver.rows.length, 1);

  store.delivery.settle({ admissionId: first.offer.id, consumerId: "a", at });
  const retried = await deliverDue(store, { at: at + 1001, config });
  assert.equal(retried.length, 1);
  assert.equal(retried[0].ok, true);
  delivery = store.delivery.get(delivery.id);
  assert.equal(delivery.status, "delivered");
  assert.equal(receiver.rows.length, 2);
});

test("a re-offer for an admission whose child is still running cancels the new delivery", async (t) => {
  const { store } = setup(t);
  const receiver = await wakeReceiver(t);
  register(store, "a", "test", receiver.url);
  const { offer } = offerFor(store);
  const at = Date.now();
  assert.equal((await deliverWake(store, offer, { at })).ok, true);
  assert.equal(receiver.rows.length, 1);

  const later = at + 1000;
  tick(store, { at: later, reachable: ["test"] });
  const [again] = tick(store, { at: later + 60, reachable: ["test"] });
  assert.ok(again?.attempt_no > offer.attempt_no);

  const result = await deliverWake(store, again, { at: later + 60 });
  assert.equal(result.ok, false);
  assert.equal(result.failed[0].error, "admission running");
  assert.equal(receiver.rows.length, 1);
  const nextDelivery = store.delivery.list({ admissionId: again.id, attemptNo: again.attempt_no, consumerId: "a" })[0];
  assert.equal(nextDelivery.status, "cancelled");
});

async function workspaceFailureCase(t, config = {}) {
  const { store } = setup(t, config);
  const receiver = await wakeReceiver(t);
  register(store, "a", "test", receiver.url);
  const { task, offer } = offerFor(store);
  const warnings = [];
  const logger = { warn: (m) => warnings.push(m) };
  return { store, receiver, task, offer, at: Date.now(), warnings, logger };
}

function assertDeferredByWorkspace(store, offer, at) {
  const delivery = store.delivery.allForAttempt(offer.id, offer.attempt_no)[0];
  assert.equal(delivery.status, "pending");
  assert.equal(delivery.attempts, 1);
  assert.equal(delivery.next_at, at + 10);
  assert.match(delivery.last_error, /^workspace: /);
  return delivery;
}

test("a workspace failure defers the wake with backoff and succeeds once repaired", async (t) => {
  const { store, receiver, task, offer, at, warnings, logger } = await workspaceFailureCase(t);
  const workspacePath = store.workspace.read(task.id).path;
  rmSync(workspacePath, { recursive: true, force: true });
  writeFileSync(workspacePath, "not a directory");

  const result = await deliverWake(store, offer, { at, logger });
  assert.equal(result.ok, false);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].status, 0);
  assert.equal(result.failed[0].execution, "active");
  assert.match(result.failed[0].error, /^workspace: /);
  assert.equal(receiver.rows.length, 0);
  let delivery = assertDeferredByWorkspace(store, offer, at);
  const attemptRow = store.db.prepare("SELECT status, error FROM webhook_delivery_attempts WHERE delivery_id=? ORDER BY id DESC LIMIT 1").get(delivery.id);
  assert.equal(attemptRow.status, "retry");
  assert.match(attemptRow.error, /^workspace: /);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /deferred: workspace: /);
  assert.equal(store.admission.get(offer.id).status, "offered");
  rmSync(workspacePath, { force: true });
  const retried = await deliverDue(store, { at: at + 10, logger });
  assert.equal(retried.length, 1);
  assert.equal(retried[0].ok, true);
  delivery = store.delivery.get(delivery.id);
  assert.equal(delivery.status, "delivered");
  assert.equal(delivery.attempts, 2);
  assert.equal(receiver.rows.length, 1);
  assert.equal(existsSync(workspacePath), true);
});

test("a workspace failure kills the delivery and admission at max attempts", async (t) => {
  const { store } = setup(t, { dispatchDeliveryMaxAttempts: 1 });
  const receiver = await wakeReceiver(t);
  register(store, "a", "test", receiver.url);
  const { task, offer } = offerFor(store);
  const at = Date.now();
  const warnings = [];

  const workspacePath = store.workspace.read(task.id).path;
  rmSync(workspacePath, { recursive: true, force: true });
  writeFileSync(workspacePath, "not a directory");

  const result = await deliverWake(store, offer, { at, logger: { warn: (m) => warnings.push(m) } });
  assert.equal(result.ok, false);
  assert.match(result.failed[0].error, /^workspace: /);
  const delivery = store.delivery.allForAttempt(offer.id, offer.attempt_no)[0];
  assert.equal(delivery.status, "dead");
  assert.equal(delivery.attempts, 1);
  assert.equal(store.admission.get(offer.id).status, "expired");
  assert.equal(receiver.rows.length, 0);
  assert.equal(warnings.length, 1);
});

test("deliverDue cancels a delivery for a stale attempt and for a non-offered admission", async (t) => {
  const { store } = setup(t);
  const receiver = await wakeReceiver(t);
  register(store, "a", "test", receiver.url);
  const first = offerFor(store);
  const second = offerFor(store);
  const at = Date.now();

  store.delivery.ensure({
    admissionId: first.offer.id,
    attemptNo: 999,
    consumerId: "a",
    at,
  });
  store.admission.fail(second.offer.id, at);
  store.delivery.ensure({
    admissionId: second.offer.id,
    attemptNo: second.offer.attempt_no,
    consumerId: "a",
    at,
  });

  const results = await deliverDue(store, { at });

  assert.deepEqual(results, []);
  assert.equal(store.delivery.list({ admissionId: first.offer.id, attemptNo: 999, consumerId: "a" })[0].status, "cancelled");
  assert.equal(store.delivery.list({ admissionId: second.offer.id, attemptNo: second.offer.attempt_no, consumerId: "a" })[0].status, "cancelled");
  assert.equal(receiver.rows.length, 0);
});

test("a permanent failure with a successor does not fail the admission and hands it over", async (t) => {
  const { store } = setup(t);
  const dead = await wakeReceiver(t, { statuses: [404] });
  const live = await wakeReceiver(t);
  register(store, "a", "test", dead.url);
  register(store, "b", "test", live.url);
  const { offer } = offerFor(store);
  const at = Date.now();
  store.db.prepare("UPDATE admission_attempts SET active_consumer_id='a', lease_epoch=0, lease_until=? WHERE admission_id=? AND ended_at IS NULL")
    .run(at + 90000, offer.id);

  const first = await deliverWake(store, offer, { at });
  assert.equal(first.ok, false);
  assert.equal(first.failed[0].status, 404);
  assert.equal(store.webhook.get({ topic: "dispatch", id: "a" }).state, "disabled");
  assert.equal(store.admission.get(offer.id).status, "offered");
  assert.equal(dead.rows.length, 1);

  const second = await deliverDue(store, { at: at + 1 });
  assert.equal(second.length, 1);
  assert.equal(second[0].ok, true);
  assert.equal(second[0].consumerId, "b");
  assert.equal(store.admission.get(offer.id).active_consumer_id, "b");
  assert.equal(store.db.prepare("SELECT lease_epoch FROM admission_attempts WHERE admission_id=? AND ended_at IS NULL").get(offer.id).lease_epoch, 1);
  assert.equal(live.rows.length, 1);
  assert.equal(live.rows[0].body.admissionId, offer.id);
  assert.equal(store.admission.get(offer.id).status, "offered");
});

test("deliverDue retries a delivery whose send throws unexpectedly", async (t) => {
  const { store } = setup(t);
  register(store, "a", "test", "http://127.0.0.1:1/wake");
  const { offer } = offerFor(store);
  const at = Date.now();
  const warnings = [];
  store.webhook.get = () => { throw new Error("boom"); };

  const result = await deliverWake(store, offer, { at, logger: { warn: (m) => warnings.push(m) } });

  assert.deepEqual(result, { ok: false, delivered: [], failed: [] });
  const delivery = store.delivery.allForAttempt(offer.id, offer.attempt_no)[0];
  assert.equal(delivery.status, "pending");
  assert.equal(delivery.attempts, 1);
  assert.equal(delivery.next_at, at + 10);
  assert.equal(delivery.last_error, "boom");
  const attemptRow = store.db.prepare("SELECT status, error FROM webhook_delivery_attempts WHERE delivery_id=? ORDER BY id DESC LIMIT 1").get(delivery.id);
  assert.equal(attemptRow.status, "retry");
  assert.equal(attemptRow.error, "boom");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /crashed: boom/);
});
