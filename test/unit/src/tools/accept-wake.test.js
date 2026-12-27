import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAcceptWakeTools } from "../../../../src/tools/accept-wake.js";
import { createStore } from "../../../../src/store/index.js";

function fakeTools(result, recorded = []) {
  const store = {
    admission: {
      acceptWake(args) {
        recorded.push(args);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
  return { tools: createAcceptWakeTools({ store, logger: null }), recorded };
}

test("accepts a wake, trims the id, normalizes numbers, and returns the lease", async () => {
  const accepted = {
    admissionId: "ADM-1",
    attemptNo: 2,
    consumerId: "cons_1",
    leaseEpoch: 1,
    leaseUntil: 123456,
    acceptedAt: 123000,
  };
  const { tools, recorded } = fakeTools(accepted);
  const res = await tools.backlog_accept_wake(
    { admissionId: "  ADM-1  ", attemptNo: "2", leaseEpoch: "0" },
    { consumer: "cons_1" },
    {},
  );
  assert.deepEqual(recorded, [{
    id: "ADM-1",
    attemptNo: 2,
    consumerId: "cons_1",
    leaseEpoch: 0,
    leaseMs: 120000,
  }]);
  assert.deepEqual(res.details, { status: "ok", admissionId: "ADM-1", attemptNo: 2, leaseEpoch: 1 });
  assert.deepEqual(JSON.parse(res.content[0].text), { ok: true, ...accepted });
  assert.equal(res.isError, undefined);
});

test("leaseMs is the larger of the consumer ttl and offer window", async () => {
  const { tools, recorded } = fakeTools({ leaseEpoch: 1 });
  const identity = { consumer: "cons_1" };
  await tools.backlog_accept_wake(
    { admissionId: "ADM-1", attemptNo: 1, leaseEpoch: 0 },
    identity,
    { dispatchConsumerTtlMs: 200000, dispatchOfferMs: 30000 },
  );
  await tools.backlog_accept_wake(
    { admissionId: "ADM-1", attemptNo: 1, leaseEpoch: 0 },
    identity,
    { dispatchConsumerTtlMs: 30000, dispatchOfferMs: 180000 },
  );
  await tools.backlog_accept_wake(
    { admissionId: "ADM-1", attemptNo: 1, leaseEpoch: 0 },
    identity,
    { dispatchConsumerTtlMs: 45000 },
  );
  assert.deepEqual(recorded.map((call) => call.leaseMs), [200000, 180000, 120000]);
});

test("refuses a missing or malformed admissionId and attemptNo", async () => {
  const { tools, recorded } = fakeTools({ leaseEpoch: 1 });
  const identity = { consumer: "cons_1" };
  const badArgs = [
    {},
    { admissionId: "   ", attemptNo: 1 },
    { admissionId: 42, attemptNo: 1 },
    { admissionId: "ADM-1" },
    { admissionId: "ADM-1", attemptNo: 1.5 },
    { admissionId: "ADM-1", attemptNo: "abc" },
  ];
  for (const args of badArgs) {
    const res = await tools.backlog_accept_wake(args, identity, {});
    assert.equal(res.isError, true);
    assert.equal(res.details.status, "rejected");
    assert.equal(res.details.reason, "rejected");
    assert.equal(res.content[0].text, "backlog_accept_wake: admissionId and attemptNo are required");
  }
  assert.deepEqual(recorded, [], "validation refuses before touching the store");
});

test("refuses a caller without a consumer id", async () => {
  const { tools, recorded } = fakeTools({ leaseEpoch: 1 });
  for (const identity of [{}, { consumer: "" }, { consumer: null }]) {
    const res = await tools.backlog_accept_wake({ admissionId: "ADM-1", attemptNo: 1, leaseEpoch: 0 }, identity, {});
    assert.equal(res.isError, true);
    assert.equal(res.details.status, "rejected");
    assert.equal(res.details.reason, "rejected");
    assert.equal(res.content[0].text, "backlog_accept_wake: caller has no consumer id");
  }
  assert.deepEqual(recorded, []);
});

test("maps store errors to stale_lease, rejected and error results", async () => {
  const identity = { consumer: "cons_1" };
  const base = { admissionId: "ADM-9", attemptNo: 3, leaseEpoch: 0 };

  const notLive = await fakeTools({ error: "not_live" }).tools.backlog_accept_wake(base, identity, {});
  assert.equal(notLive.isError, true);
  assert.deepEqual(notLive.details, { status: "rejected", reason: "stale_lease", admissionId: "ADM-9", attemptNo: 3 });
  assert.equal(notLive.content[0].text, "ADM-9 attempt 3 is not live; re-read recover.");

  const wrongKind = await fakeTools({ error: "wrong_kind" }).tools.backlog_accept_wake(base, identity, {});
  assert.equal(wrongKind.isError, true);
  assert.deepEqual(wrongKind.details, { status: "rejected", reason: "rejected", admissionId: "ADM-9" });
  assert.equal(wrongKind.content[0].text, "ADM-9 is a task wake; use backlog_claim.");

  const staleLease = await fakeTools({ error: "stale_lease" }).tools.backlog_accept_wake(base, identity, {});
  assert.equal(staleLease.isError, true);
  assert.deepEqual(staleLease.details, { status: "rejected", reason: "stale_lease", admissionId: "ADM-9", attemptNo: 3 });
  assert.equal(staleLease.content[0].text, "ADM-9 is leased by another consumer or epoch.");

  const other = await fakeTools({ error: "bad_request" }).tools.backlog_accept_wake(base, identity, {});
  assert.equal(other.isError, true);
  assert.deepEqual(other.details, { status: "rejected", reason: "error", admissionId: "ADM-9" });
  assert.equal(other.content[0].text, "backlog_accept_wake failed: bad_request");
});

test("a thrown store error is logged and returned as an error result", async () => {
  const logs = [];
  const store = {
    admission: {
      acceptWake() {
        throw new Error("database is locked");
      },
    },
  };
  const tools = createAcceptWakeTools({ store, logger: { warn: (line) => logs.push(line) } });
  const res = await tools.backlog_accept_wake(
    { admissionId: "ADM-7", attemptNo: 1, leaseEpoch: 0 },
    { consumer: "cons_1" },
    {},
  );
  assert.equal(res.isError, true);
  assert.deepEqual(res.details, { status: "rejected", reason: "error", admissionId: "ADM-7" });
  assert.equal(res.content[0].text, "backlog_accept_wake failed: database is locked");
  assert.deepEqual(logs, ["backlog_accept_wake failed: database is locked"]);
});

function setupAcceptWake(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-accept-wake-"));
  const store = createStore({
    dbPath: path.join(dir, "store.sqlite"),
    config: { dispatchConsumerTtlMs: 9000, dispatchOfferMs: 3000 },
  });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const row = store.admission.enqueue({ kind: "story", itemId: epic.id, harness: "test", agentId: "planner" });
  const offered = store.admission.markOffered(row.id, Date.now());
  const { backlog_accept_wake } = createAcceptWakeTools({ store, logger: null });
  const identity = { harness: "test", agent: "planner", session: "s", consumer: "cons_1" };
  return { store, offered, backlog_accept_wake, identity };
}

async function assertStaleRejections(store, offered, identity, backlog_accept_wake) {
  const staleEpoch = await backlog_accept_wake(
    { admissionId: offered.id, attemptNo: offered.attempt_no, leaseEpoch: 0 },
    identity,
    store.config,
  );
  assert.equal(staleEpoch.details.reason, "stale_lease");

  const otherConsumer = await backlog_accept_wake(
    { admissionId: offered.id, attemptNo: offered.attempt_no, leaseEpoch: 1 },
    { ...identity, consumer: "cons_2" },
    store.config,
  );
  assert.equal(otherConsumer.details.reason, "stale_lease");

  const wrongAttempt = await backlog_accept_wake(
    { admissionId: offered.id, attemptNo: offered.attempt_no + 1, leaseEpoch: 1 },
    identity,
    store.config,
  );
  assert.equal(wrongAttempt.details.reason, "stale_lease");
  assert.match(wrongAttempt.content[0].text, /is not live; re-read recover\./);
}

test("accepts a live planner wake against the store and fences the lease epoch", async (t) => {
  const { store, offered, backlog_accept_wake, identity } = setupAcceptWake(t);

  const first = await backlog_accept_wake(
    { admissionId: offered.id, attemptNo: offered.attempt_no, leaseEpoch: 0 },
    identity,
    store.config,
  );
  assert.equal(first.details.status, "ok");
  const body = JSON.parse(first.content[0].text);
  assert.equal(body.admissionId, offered.id);
  assert.equal(body.attemptNo, offered.attempt_no);
  assert.equal(body.consumerId, "cons_1");
  assert.equal(body.leaseEpoch, 1);
  assert.equal(first.details.leaseEpoch, 1);
  assert.equal(body.leaseUntil - body.acceptedAt, 9000);

  await assertStaleRejections(store, offered, identity, backlog_accept_wake);
});
