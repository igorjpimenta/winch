import { test } from "node:test";
import assert from "node:assert/strict";
import { runWebhook } from "../../../../src/cli/webhook.js";

function capture(t) {
  const originalLog = console.log;
  const originalError = console.error;
  const originalExit = process.exit;
  const originalExitCode = process.exitCode;
  const originalEnvBearer = process.env.WINCH_WEBHOOK_BEARER;
  const logs = [];
  const errors = [];
  const exits = [];
  console.log = (...args) => logs.push(args.join(" "));
  console.error = (...args) => errors.push(args.join(" "));
  process.exit = (code) => {
    exits.push(code);
    throw new Error(`exit:${code}`);
  };
  t.after(() => {
    console.log = originalLog;
    console.error = originalError;
    process.exit = originalExit;
    process.exitCode = originalExitCode;
    if (originalEnvBearer === undefined) delete process.env.WINCH_WEBHOOK_BEARER;
    else process.env.WINCH_WEBHOOK_BEARER = originalEnvBearer;
  });
  return { logs, errors, exits };
}

function fakeEndpoint() {
  return {
    topic: "dispatch",
    id: "exec-1",
    harness: "openclaw",
    executorId: "exec-1",
    url: "http://gw/wake",
    bearer: "s3cret",
    timeoutMs: 1500,
    lastSeenAt: null,
    instanceId: null,
    generation: 1,
    state: "active",
    failureCount: 0,
    disabledAt: null,
    leaseUntil: null,
    managed: true,
  };
}

function fakeWebhookApi(endpoint, calls) {
  return {
    list(query) {
      calls.push({ list: query });
      return [endpoint];
    },
    upsert(input) {
      calls.push({ upsert: input });
      return { ...endpoint, ...input, generated: undefined };
    },
    remove(query) {
      calls.push({ remove: query });
      return query.id === "exec-1";
    },
  };
}

function fakeDeliveryRow() {
  return {
    id: "d1", admission_id: "ADM-1", attempt_no: 1, event_id: "E1",
    consumer_id: "CON-1", status: "dead", attempts: 3, next_at: 10,
    last_status: 502, last_error: "boom", delivered_at: null, dead_at: 20,
  };
}

function fakeDeliveryApi(calls) {
  return {
    list(query) {
      calls.push({ deliveries: query });
      return [fakeDeliveryRow()];
    },
  };
}

function fakeStore(calls = []) {
  const endpoint = fakeEndpoint();
  const store = {
    calls,
    closed: false,
    config: { webhookTimeoutMs: 1500 },
    webhook: fakeWebhookApi(endpoint, calls),
    delivery: fakeDeliveryApi(calls),
    close() { store.closed = true; },
  };
  return store;
}

async function assertRegisterRefusal(rest) {
  const store = fakeStore();
  await assert.rejects(
    () => runWebhook({ rest, openStore: () => store, plan: {} }),
    /exit:2/,
  );
  return store;
}

test("unknown webhook subcommands print usage and fail", async (t) => {
  const { errors, exits } = capture(t);
  let opened = 0;
  await assert.rejects(
    () => runWebhook({ rest: ["bogus"], openStore: () => { opened += 1; return {}; }, plan: {} }),
    /exit:2/,
  );
  assert.deepEqual(exits, [2]);
  assert.match(errors[0], /usage: winch webhook/);
  assert.equal(opened, 0);
});

test("bearer prints 64 hex chars without opening the store", async (t) => {
  const { logs } = capture(t);
  await runWebhook({ rest: ["bearer"], openStore: () => { throw new Error("should not open"); }, plan: {} });
  assert.match(logs[0], /^[0-9a-f]{64}$/);
});

test("list masks endpoint bearers and passes topic/harness filters", async (t) => {
  const { logs } = capture(t);
  const calls = [];
  const store = fakeStore(calls);
  await runWebhook({ rest: ["list", "--topic", "dispatch", "--harness", "openclaw"], openStore: () => store, plan: {} });
  assert.deepEqual(calls[0].list, { topic: "dispatch", harness: "openclaw" });
  const [row] = JSON.parse(logs[0]);
  assert.equal(row.bearer, "<set>");
  assert.doesNotMatch(logs[0], /s3cret/);
  assert.equal(row.executorId, "exec-1");
  assert.equal(store.closed, true);
});

test("deliveries validates limit and maps ledger rows", async (t) => {
  const { logs, exits } = capture(t);
  const calls = [];
  const store = fakeStore(calls);
  await runWebhook({
    rest: ["deliveries", "--status", "dead", "--admission", "ADM-1", "--consumer", "CON-1", "--limit", "5"],
    openStore: () => store,
    plan: {},
  });
  assert.deepEqual(calls[0].deliveries, { admissionId: "ADM-1", consumerId: "CON-1", status: "dead", limit: 5 });
  const out = JSON.parse(logs[0]);
  assert.equal(out.count, 1);
  assert.equal(out.rows[0].admissionId, "ADM-1");
  assert.equal(out.rows[0].lastError, "boom");
  assert.equal(store.closed, true);

  const bad = fakeStore();
  await assert.rejects(
    () => runWebhook({ rest: ["deliveries", "--limit", "0"], openStore: () => bad, plan: {} }),
    /exit:2/,
  );
  assert.deepEqual(exits, [2]);
  assert.equal(bad.closed, true);
});

test("register generates a bearer when none is given and defaults dispatch ids", async (t) => {
  delete process.env.WINCH_WEBHOOK_BEARER;
  const { logs, errors, exits } = capture(t);
  const calls = [];
  const store = fakeStore(calls);
  await runWebhook({
    rest: ["register", "--topic", "dispatch", "--harness", "openclaw", "--url", "http://gw/wake"],
    openStore: () => store,
    plan: {},
  });
  const [call] = calls;
  assert.equal(call.upsert.topic, "dispatch");
  assert.equal(call.upsert.harness, "openclaw");
  assert.match(call.upsert.id, /^manual-[0-9a-f]{12}$/);
  assert.equal(call.upsert.executorId, call.upsert.id);
  assert.match(call.upsert.bearer, /^[0-9a-f]{64}$/);
  const printed = JSON.parse(logs[0]);
  assert.equal(printed.bearer, call.upsert.bearer);
  assert.equal(store.closed, true);

  const missing = await assertRegisterRefusal(["register", "--harness", "openclaw"]);
  assert.match(errors.at(-1), /requires --url/);
  assert.equal(missing.closed, true);

  const noHarness = await assertRegisterRefusal(["register", "--url", "http://gw/wake"]);
  assert.match(errors.at(-1), /requires --harness/);
  assert.equal(noHarness.closed, true);
  assert.deepEqual(exits, [2, 2]);
});

test("register masks a supplied bearer and revoke removes or refuses an endpoint", async (t) => {
  const { logs, errors, exits } = capture(t);
  const calls = [];
  const store = fakeStore(calls);
  await runWebhook({
    rest: ["register", "--topic", "dispatch", "--harness", "openclaw", "--url", "http://gw/wake", "--id", "exec-1", "--bearer", "given"],
    openStore: () => store,
    plan: {},
  });
  assert.equal(calls[0].upsert.bearer, "given");
  assert.equal(JSON.parse(logs[0]).bearer, "<set>");
  assert.equal(store.closed, true);

  const removeStore = fakeStore(calls);
  await runWebhook({ rest: ["revoke", "--topic", "dispatch", "--id", "exec-1"], openStore: () => removeStore, plan: {} });
  assert.deepEqual(calls.at(-1).remove, { topic: "dispatch", id: "exec-1" });
  assert.deepEqual(JSON.parse(logs[1]), { revoked: "dispatch/exec-1" });
  assert.equal(removeStore.closed, true);

  const missing = fakeStore(calls);
  await assert.rejects(
    () => runWebhook({ rest: ["revoke", "--topic", "dispatch", "--id", "nope"], openStore: () => missing, plan: {} }),
    /exit:1/,
  );
  assert.match(errors.at(-1), /no webhook endpoint for dispatch\/nope/);
  assert.equal(missing.closed, true);
  assert.deepEqual(exits, [1]);
});
