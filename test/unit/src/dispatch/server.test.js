import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { startDispatchServer } from "../../../../src/dispatch/server.js";
import { tick } from "../../../../src/dispatch/core.js";

function setup(t, config = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-server-"));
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

async function serve(t, store, opts = {}) {
  const srv = await startDispatchServer({ store, port: 0, intervalMs: 60000, ...opts });
  t.after(() => srv.close());
  return srv;
}

function baseUrl(srv) {
  return `http://127.0.0.1:${srv.port}`;
}

function setToken(t, value) {
  const previous = process.env.WINCH_DISPATCH_TOKEN;
  if (value === undefined) delete process.env.WINCH_DISPATCH_TOKEN;
  else process.env.WINCH_DISPATCH_TOKEN = value;
  t.after(() => {
    if (previous === undefined) delete process.env.WINCH_DISPATCH_TOKEN;
    else process.env.WINCH_DISPATCH_TOKEN = previous;
  });
}

function post(base, pathname, body, headers = {}) {
  return fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function createTask(store, { title = "T", harness = "test", agent = "worker", capabilities } = {}) {
  const epic = store.epic.create({ title: `E-${title}`, status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: `S-${title}`, status: "in_progress" });
  return store.task.create({
    storyId: story.id,
    title,
    status: "ready",
    executionKind: "manual",
    assigned: agent,
    assigneeHarness: harness,
    capabilities,
  });
}

async function waitFor(check, timeoutMs = 1500) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("startDispatchServer refuses a non-loopback host without a token", (t) => {
  setToken(t, undefined);
  const { dir, store } = setup(t);

  assert.throws(
    () => startDispatchServer({ store, port: 0, host: "0.0.0.0", intervalMs: 60000 }),
    /non-loopback host without WINCH_DISPATCH_TOKEN/,
  );
  assert.equal(existsSync(path.join(dir, "serve.lock")), false, "refusal happens before the lock is claimed");
});

test("claims the serve lock, rejects a second pump, and releases the lock on close", async (t) => {
  const { dir, store } = setup(t);
  const lockPath = path.join(dir, "serve.lock");

  const first = await startDispatchServer({ store, port: 0, intervalMs: 60000 });
  assert.ok(existsSync(lockPath));
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, process.pid);

  assert.throws(
    () => startDispatchServer({ store, port: 0, intervalMs: 60000 }),
    new RegExp(`another dispatch pump is serving this store \\(pid ${process.pid}\\)`),
  );

  await first.close();
  assert.equal(existsSync(lockPath), false);

  const second = await serve(t, store);
  assert.ok(second.port > 0);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, process.pid);
});

test("overwrites a corrupt or dead-pid serve lock", async (t) => {
  const { dir, store } = setup(t);
  const lockPath = path.join(dir, "serve.lock");

  writeFileSync(lockPath, "not json");
  const first = await startDispatchServer({ store, port: 0, intervalMs: 60000 });
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, process.pid);
  await first.close();

  writeFileSync(lockPath, JSON.stringify({ pid: 2147483646, startedAt: 1 }));
  const second = await startDispatchServer({ store, port: 0, intervalMs: 60000 });
  t.after(() => second.close());
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, process.pid);
  assert.ok(second.port > 0);
});

test("rejects invalid JSON and oversized request bodies", async (t) => {
  const { store } = setup(t);
  const srv = await serve(t, store);
  const base = baseUrl(srv);

  let res = await post(base, "/dispatch/notify", "{not json");
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "invalid json body" });

  res = await post(base, "/dispatch/register", "{not json");
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "invalid json body" });

  res = await post(base, "/dispatch/notify", "x".repeat(1024 * 1024 + 10));
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: "body too large" });

  res = await post(base, "/dispatch/notify", "");
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true });
});

async function servingStore(t, config = {}) {
  const { store } = setup(t, config);
  const srv = await serve(t, store);
  return { store, base: baseUrl(srv) };
}

async function postRegister(base, overrides = {}) {
  const res = await post(base, "/dispatch/register", {
    harness: "test",
    consumerId: "c1",
    executorId: "exec-a",
    url: "http://127.0.0.1:9/wake",
    bearer: "secret-token",
    ...overrides,
  });
  return { res, body: await res.json() };
}

test("register validates required fields, URLs, and bearer", async (t) => {
  const { store, base } = await servingStore(t);

  let res = await post(base, "/dispatch/register", {});
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /requires harness and consumerId or executorId/);

  res = await post(base, "/dispatch/register", { harness: "   ", consumerId: "c1" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /requires harness and consumerId or executorId/);

  res = await post(base, "/dispatch/register", { harness: "test", consumerId: "c1", url: "ftp://127.0.0.1/wake", bearer: "tok" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /webhook url must be http/);

  res = await post(base, "/dispatch/register", { harness: "test", consumerId: "c1", url: "http://127.0.0.1:1/wake" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /webhook requires a bearer/);

  res = await post(base, "/dispatch/register", { harness: "test", consumerId: "c1", url: "http://127.0.0.1:1/wake", bearer: "tok", timeoutMs: 0 });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /timeoutMs must be a positive integer/);

  assert.deepEqual(store.webhook.list({ topic: "dispatch" }), []);
});

async function assertFreshRegistration(store, base) {
  const { res, body } = await postRegister(base);
  assert.equal(res.status, 201);
  assert.equal(body.ok, true);
  assert.equal(body.topic, "dispatch");
  assert.equal(body.id, "c1");
  assert.equal(body.harness, "test");
  assert.equal(body.executorId, "exec-a");
  assert.equal(body.instanceId, "exec-a");
  assert.equal(body.generation, 0);
  assert.equal(typeof body.leaseUntil, "number");
  assert.equal(JSON.stringify(body).includes("secret-token"), false);
  assert.equal(body.bearer, undefined);
  const stored = store.webhook.get({ topic: "dispatch", id: "c1" });
  assert.equal(stored.bearer, "secret-token");
  assert.equal(stored.managed, true);
  assert.equal(stored.timeoutMs, null);
}

test("register upserts consumer metadata, hides the bearer, and handles fresh and stale registrations", async (t) => {
  const { store, base } = await servingStore(t, { dispatchConsumerTtlMs: 1000 });
  await assertFreshRegistration(store, base);

  store.webhook.recordFailure({ topic: "dispatch", id: "c1", status: 500, permanent: true, at: 1 });
  assert.equal(store.webhook.get({ topic: "dispatch", id: "c1" }).state, "disabled");

  let { res, body } = await postRegister(base, { url: "http://127.0.0.1:10/wake", fresh: true });
  assert.equal(res.status, 201);
  assert.equal(body.generation, 0);
  assert.equal(store.webhook.get({ topic: "dispatch", id: "c1" }).state, "active");
  assert.equal(store.webhook.get({ topic: "dispatch", id: "c1" }).failureCount, 0);

  const conflict = await postRegister(base, { executorId: "exec-b", url: "http://127.0.0.1:11/wake", bearer: "other-token" });
  assert.equal(conflict.res.status, 409);
  assert.equal(conflict.body.code, "stale_instance");
  assert.equal(conflict.body.current.instanceId, "exec-a");
  assert.equal(conflict.body.current.state, "active");
  assert.equal(conflict.body.current.bearer, undefined);
  assert.equal(JSON.stringify(conflict.body).includes("secret-token"), false);

  store.db.prepare("UPDATE webhooks SET lease_until=0 WHERE topic='dispatch' AND id='c1'").run();
  ({ res, body } = await postRegister(base, { executorId: "exec-b", url: "http://127.0.0.1:11/wake", bearer: "other-token" }));
  assert.equal(res.status, 201);
  assert.equal(body.instanceId, "exec-b");
  assert.equal(body.generation, 1);
  assert.equal(store.webhook.get({ topic: "dispatch", id: "c1" }).bearer, "other-token");
});

async function notifyCase(t) {
  const { store } = setup(t);
  const srv = await serve(t, store);
  const base = baseUrl(srv);
  store.webhook.upsert({
    topic: "dispatch", id: "a", harness: "test", instanceId: "a",
    url: "http://127.0.0.1:1/wake", bearer: "tok", managed: true,
  });
  const task = createTask(store, { capabilities: ["workspace"] });
  const [offer] = tick(store, { reachable: ["test"] });
  assert.ok(offer);
  store.delivery.markRunning({ admissionId: offer.id, attemptNo: offer.attempt_no, consumerId: "a", at: Date.now() });
  assert.equal(store.delivery.isRunning(offer.id), true);
  return { store, base, task, offer };
}

test("notify settles deliveries by admission and resumes by item, respecting the consumer", async (t) => {
  const { store, base, task, offer } = await notifyCase(t);

  let res = await post(base, "/dispatch/notify", { type: "settle", admissionId: offer.id, consumerId: "b" });
  assert.equal(res.status, 202);
  assert.equal(store.delivery.isRunning(offer.id), true, "another consumer's settle is ignored");

  res = await post(base, "/dispatch/notify", { type: "settle", admissionId: offer.id, attemptNo: offer.attempt_no, consumerId: "a" });
  assert.equal(res.status, 202);
  assert.equal(store.delivery.isRunning(offer.id), false);

  store.resume.hand({ itemId: task.id, attemptKey: "att-1", attemptNo: 1, consumerId: "a", at: Date.now() });
  assert.equal(store.resume.isRunning(task.id, { attemptKey: "att-1", consumerId: "a" }), true);

  res = await post(base, "/dispatch/notify", { type: "settle", itemId: task.id, attemptId: "att-1", consumerId: "b" });
  assert.equal(res.status, 202);
  assert.equal(store.resume.isRunning(task.id, { attemptKey: "att-1", consumerId: "a" }), true);

  res = await post(base, "/dispatch/notify", { type: "settle", itemId: task.id, attemptId: "att-1", consumerId: "a" });
  assert.equal(res.status, 202);
  assert.equal(store.resume.isRunning(task.id, { attemptKey: "att-1", consumerId: "a" }), false);

  res = await post(base, "/dispatch/notify", { type: "other" });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true });
});

async function withheldStartCase(t) {
  // Own store: the shared fixture's short offer TTL races a slow runner.
  const { store } = setup(t, { dispatchOfferMs: 120000 });
  const warnings = [];
  const srv = await serve(t, store, { logger: { warn: (m) => warnings.push(m) } });
  const base = baseUrl(srv);
  store.webhook.upsert({
    topic: "dispatch", id: "a", harness: "test", instanceId: "a",
    url: "http://127.0.0.1:1/wake", bearer: "tok", managed: true,
  });
  const task = createTask(store, { capabilities: ["workspace"] });
  const workspacePath = store.workspace.read(task.id).path;
  rmSync(workspacePath, { recursive: true, force: true });
  writeFileSync(workspacePath, "not a directory");
  return { store, base, task, workspacePath, warnings };
}

test("recover withholds a start when the workspace cannot be prepared and retries after repair", async (t) => {
  const { store, base, task, workspacePath, warnings } = await withheldStartCase(t);

  let res = await post(base, "/dispatch/recover", { harness: "test", consumerId: "a" });
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.deepEqual(body.start, [], "the failed workspace withholds the start row");
  assert.ok(warnings.some((m) => /recover withholding/.test(m) && /workspace/.test(m)));
  const withheld = store.delivery.list({ consumerId: "a" });
  assert.equal(withheld.length, 1);
  assert.equal(withheld[0].status, "pending");
  assert.equal(store.delivery.isRunning(withheld[0].admission_id, { consumerId: "a" }), false);

  rmSync(workspacePath, { force: true });
  res = await post(base, "/dispatch/recover", { harness: "test", consumerId: "a" });
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.start.length, 1);
  assert.equal(body.start[0].itemId, task.id);
  assert.deepEqual(body.start[0].capabilities, ["workspace"]);
  assert.equal(existsSync(workspacePath), true);
  assert.equal(store.delivery.isRunning(body.start[0].admissionId, { consumerId: "a" }), true);
});

test("recover withholds a resume when the workspace cannot be prepared and settles the handoff", async (t) => {
  const { store } = setup(t);
  const warnings = [];
  const srv = await serve(t, store, { logger: { warn: (m) => warnings.push(m) } });
  const base = baseUrl(srv);
  const task = createTask(store, { capabilities: ["workspace"] });
  store.task.claim({ id: task.id, agentId: "worker", harness: "test", session: "s", consumerId: "a" });
  const workspacePath = store.workspace.read(task.id).path;
  rmSync(workspacePath, { recursive: true, force: true });
  writeFileSync(workspacePath, "not a directory");

  let res = await post(base, "/dispatch/recover", { harness: "test", consumerId: "a" });
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.deepEqual(body.resume, [], "the failed workspace withholds the resume row");
  assert.ok(warnings.some((m) => /recover withholding resume/.test(m)));
  const resumeRows = store.db.prepare("SELECT * FROM resume_deliveries WHERE item_id=?").all(task.id);
  assert.equal(resumeRows.length, 1);
  assert.notEqual(resumeRows[0].settled_at, null, "the handoff is settled so it can be retried");

  rmSync(workspacePath, { force: true });
  res = await post(base, "/dispatch/recover", { harness: "test", consumerId: "a" });
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.resume.length, 1);
  assert.equal(body.resume[0].task.id, task.id);
  assert.deepEqual(body.resume[0].capabilities, ["workspace"]);
  assert.equal(existsSync(workspacePath), true);
});

async function capabilityCase(t) {
  const { store } = setup(t);
  const srv = await serve(t, store);
  const base = baseUrl(srv);
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  store.capability.set("workspace", { enabled: false });
  return { store, base, story };
}

async function assertStoryRead(base, story) {
  const res = await fetch(`${base}/capabilities/workspace?item=${story.id}`);
  assert.equal(res.status, 200);
  const storyRead = await res.json();
  assert.equal(storyRead.name, "workspace");
  assert.equal(storyRead.itemId, story.id);
  assert.equal(storyRead.applies, false);
  assert.equal(storyRead.enabled, false);
  assert.equal(storyRead.satisfied, false);
  assert.deepEqual(storyRead.data, {});
}

async function assertCapabilityRejections(base, task) {
  let res = await fetch(`${base}/capabilities/nope?item=${task.id}`);
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /unknown capability: nope/);

  res = await fetch(`${base}/capabilities/workspace?item=TASK-nope`);
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /not found: TASK-nope/);

  res = await fetch(`${base}/capabilities/workspace`);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /requires \/capabilities\/:name\?item=ITEM/);

  res = await fetch(`${base}/capabilities/unknown?item=${task.id}`);
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /unknown capability: unknown/);
}

test("capability routes list known toggles and reject unknown names, kinds, and items", async (t) => {
  const { store, base, story } = await capabilityCase(t);
  store.db.prepare("INSERT INTO capabilities(name, enabled, config_json, updated_at) VALUES('mystery', 1, '{}', 1)").run();
  const task = store.task.create({ storyId: story.id, title: "T", status: "backlog" });

  let res = await fetch(`${base}/capabilities`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), [
    { name: "repo", enabled: false },
    { name: "workspace", enabled: false },
  ]);

  await assertStoryRead(base, story);

  res = await fetch(`${base}/capabilities/workspace?item=${task.id}`);
  assert.equal(res.status, 200);
  const taskRead = await res.json();
  assert.equal(taskRead.applies, true);
  assert.equal(taskRead.enabled, false);
  assert.equal(taskRead.satisfied, false);
  assert.equal(taskRead.data.state, null);

  await assertCapabilityRejections(base, task);
});

async function guardedRoutesCase(t) {
  setToken(t, "secret");
  const { store } = setup(t);
  const srv = await serve(t, store);
  const base = baseUrl(srv);
  return { base, headers: { authorization: "Bearer secret" } };
}

test("management, notify, usage, and capability routes require the dispatch token when set", async (t) => {
  const { base, headers } = await guardedRoutesCase(t);

  const guarded = [
    ["GET", "/capabilities", undefined, 200],
    ["GET", "/capabilities/workspace?item=TASK-nope", undefined, 404],
    ["POST", "/dispatch/notify", {}, 202],
    ["POST", "/dispatch/register", {}, 400],
    ["POST", "/dispatch/recover", { harness: "test" }, 200],
    ["POST", "/usage", {}, 400],
  ];
  for (const [method, pathname, body, authorizedStatus] of guarded) {
    const options = method === "POST"
      ? { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {};
    let res = await fetch(`${base}${pathname}`, options);
    assert.equal(res.status, 401, `${method} ${pathname} without a token`);

    const withWrong = method === "POST"
      ? { ...options, headers: { ...options.headers, authorization: "Bearer wrong" } }
      : { headers: { authorization: "Bearer wrong" } };
    res = await fetch(`${base}${pathname}`, withWrong);
    assert.equal(res.status, 401, `${method} ${pathname} with a wrong token`);
    const withAuth = method === "POST"
      ? { ...options, headers: { ...options.headers, ...headers } }
      : { headers };
    res = await fetch(`${base}${pathname}`, withAuth);
    assert.equal(res.status, authorizedStatus, `${method} ${pathname} with the token`);
  }
});

function pruneCase(t) {
  const { store } = setup(t, { dispatchSweepMs: 10, dispatchConsumerTtlMs: 100 });
  store.webhook.upsert({
    topic: "dispatch", id: "stale", harness: "test", instanceId: "i1",
    url: "http://127.0.0.1:1/wake", bearer: "tok", managed: true, at: 1, leaseMs: 100,
  });
  store.webhook.upsert({
    topic: "dispatch", id: "off", harness: "test", instanceId: "i2",
    url: "http://127.0.0.1:2/wake", bearer: "tok", managed: true, at: 1, leaseMs: 100,
  });
  store.webhook.recordFailure({ topic: "dispatch", id: "off", status: 500, permanent: true, at: 2 });
  store.webhook.upsert({
    topic: "dispatch", id: "manual", harness: "test",
    url: "http://127.0.0.1:3/wake", bearer: "tok", at: 1,
  });
  return store;
}

test("startup prunes stale managed consumers and the sweeper cleans closed layers", async (t) => {
  const store = pruneCase(t);
  const srv = await serve(t, store);
  assert.ok(srv.port > 0);
  assert.deepEqual(store.webhook.list({ topic: "dispatch" }).map((w) => w.id), ["manual", "off"]);

  const task = createTask(store);
  const dir = store.workspace.read(task.id).path;
  store.task.update(task.id, { status: "done", actor: "test" });
  await waitFor(() => store.workspace.get(task.id) === null && !existsSync(dir));

  const removed = store.event.listFor(task.id).filter((e) => e.kind === "workspace.removed");
  assert.equal(removed.length, 1);
  assert.equal(removed[0].note, dir);

  store.webhook.upsert({
    topic: "dispatch", id: "late", harness: "test", instanceId: "i3",
    url: "http://127.0.0.1:4/wake", bearer: "tok", managed: true, at: 1, leaseMs: 100,
  });
  await waitFor(() => store.webhook.get({ topic: "dispatch", id: "late" }) === null);
  assert.equal(store.webhook.get({ topic: "dispatch", id: "manual" }).state, "active");
  assert.equal(store.webhook.get({ topic: "dispatch", id: "off" }).state, "disabled");
});

test("startup repairs queue gaps, resets offers, and keeps delivered rows", async (t) => {
  const { store } = setup(t);
  const offeredTask = createTask(store, { title: "offered" });
  const [offered] = tick(store, { reachable: ["test"] });
  assert.equal(offered.item_id, offeredTask.id);
  assert.equal(store.admission.offers("test").length, 1);

  const missedTask = createTask(store, { title: "missed" });
  const missed = store.admission.queued("test").find((r) => r.item_id === missedTask.id);
  assert.ok(missed);
  store.db.prepare("DELETE FROM admission_queue WHERE id=?").run(missed.id);
  assert.equal(store.admission.queued("test").some((r) => r.item_id === missedTask.id), false);

  await serve(t, store);

  assert.equal(store.admission.offers("test").length, 0, "startup resets offered attempts");
  const queued = store.admission.queued("test").map((r) => r.item_id);
  assert.ok(queued.includes(missedTask.id), "startup replays the event to rebuild the missing admission");
  assert.ok(queued.includes(offeredTask.id), "the reset offer is queued again");
  assert.equal(store.admission.queued("test").length, 2);
});

async function usageCase(t) {
  const { store } = setup(t);
  const srv = await serve(t, store);
  const base = baseUrl(srv);
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title: "T", status: "backlog" });
  const sess = store.session.ensure({
    harness: "test", agentId: "worker", externalSessionId: "s1", itemId: task.id, kind: "claim",
  });
  return { store, base, task, sess };
}

async function assertUsageRejections(base, sess) {
  let res = await post(base, "/usage", { sessionKey: "   ", usage: { tokensIn: 1 } });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /usage requires sessionKey/);

  res = await post(base, "/usage", { sessionKey: "nope", usage: { tokensIn: 1 } });
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /no session: nope/);

  for (const usage of [[], { tokensIn: "5" }, { model: "   " }, { costUsd: null }, undefined]) {
    res = await post(base, "/usage", { sessionKey: sess.session_key, usage });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /usage requires a non-empty usage object/);
  }
}

function usagePayload(sess) {
  return {
    sessionKey: sess.session_key,
    turnRef: " turn-1 ",
    usage: {
      model: " gpt-4 ",
      tokens_in: 10,
      tokens_out: 5,
      cache_read: 2,
      cost_usd: 0.01,
      tool_calls: 3,
    },
  };
}

test("usage rejects malformed payloads, accepts aliases, and flags duplicate turnRef", async (t) => {
  const { store, base, task, sess } = await usageCase(t);
  await assertUsageRejections(base, sess);

  const payload = usagePayload(sess);
  let res = await post(base, "/usage", payload);
  assert.equal(res.status, 201);
  const first = await res.json();
  assert.equal(first.ok, true);
  assert.equal(first.itemId, task.id);
  assert.equal(first.duplicate, false);
  assert.ok(first.id);

  res = await post(base, "/usage", payload);
  assert.equal(res.status, 201);
  const second = await res.json();
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.id, null);
  assert.equal(second.itemId, task.id);

  const summary = store.usage.summary({ itemId: task.id });
  assert.equal(summary.calls, 1);
  assert.equal(summary.tokens_in, 10);
  assert.equal(summary.tokens_out, 5);
  assert.equal(summary.cost_usd, 0.01);
});

async function toolUseCase(t) {
  setToken(t, "secret");
  const { store } = setup(t);
  const logs = [];
  const srv = await serve(t, store, { logger: { info: (line) => logs.push(line), warn: () => {} } });
  const base = baseUrl(srv);
  const auth = { authorization: "Bearer secret" };
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title: "T", status: "backlog" });
  const sess = store.session.ensure({
    harness: "test", agentId: "worker", externalSessionId: "s1", itemId: task.id, kind: "claim",
  });
  return { store, logs, base, auth, task, sess };
}

async function assertToolUseValidation(base, auth, sess) {
  let res = await post(base, "/tool-use", { sessionKey: sess.session_key, tool: "gh", command: "gh pr view" });
  assert.equal(res.status, 401);
  res = await post(base, "/tool-use", {}, auth);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /tool-use requires sessionKey/);
  res = await post(base, "/tool-use", { sessionKey: sess.session_key }, auth);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /tool-use requires tool/);
  res = await post(base, "/tool-use", { sessionKey: sess.session_key, tool: "gh" }, auth);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /tool-use requires command/);
  res = await post(base, "/tool-use", { sessionKey: "nope", tool: "gh", command: "gh --version" }, auth);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /harness:agent:session/);
}

function toolUsePayload(sess) {
  return {
    sessionKey: sess.session_key,
    tool: " gh ",
    command: " gh pr create --fill ",
    callRef: "call_1",
  };
}

async function assertBoundToolUseDedupe({ store, base, auth, sess, task, logs }) {
  const payload = toolUsePayload(sess);
  let res = await post(base, "/tool-use", payload, auth);
  assert.equal(res.status, 201);
  const first = await res.json();
  assert.equal(first.ok, true);
  assert.equal(first.itemId, task.id);
  assert.equal(first.sessionKey, sess.session_key);
  assert.equal(first.duplicate, false);
  assert.ok(first.id);
  assert.equal(logs.at(-1), `winch: tool gh from ${sess.session_key}`);

  res = await post(base, "/tool-use", payload, auth);
  assert.equal(res.status, 201);
  const second = await res.json();
  assert.equal(second.duplicate, true);
  assert.equal(second.id, null);
  const rows = store.toolUse.list({ itemId: task.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].harness, "test");
  assert.equal(rows[0].agentId, "worker");
  assert.equal(rows[0].externalSessionId, "s1");
  assert.equal(rows[0].sessionId, sess.id);
  assert.equal(rows[0].tool, "gh");
  assert.equal(rows[0].command, "gh pr create --fill");
  assert.equal(rows[0].callRef, "call_1");
}

async function assertUnboundToolUse(store, base, auth, logs) {
  const res = await post(base, "/tool-use", {
    sessionKey: "opencode:build:ses_unbound",
    tool: "gh",
    command: "gh --version",
  }, auth);
  assert.equal(res.status, 201);
  const unbound = await res.json();
  assert.equal(unbound.itemId, null);
  const unboundRows = store.toolUse.list({ tool: "gh", harness: "opencode" });
  assert.equal(unboundRows.length, 1);
  assert.equal(unboundRows[0].agentId, "build");
  assert.equal(unboundRows[0].externalSessionId, "ses_unbound");
  assert.equal(unboundRows[0].itemId, null);
  assert.equal(unboundRows[0].sessionId, null);
  assert.equal(logs.at(-1), "winch: tool gh from opencode:build:ses_unbound");
}

test("POST /tool-use records bound and unbound gh invocations with auth and dedupe", async (t) => {
  const { store, logs, base, auth, task, sess } = await toolUseCase(t);
  await assertToolUseValidation(base, auth, sess);
  await assertBoundToolUseDedupe({ store, base, auth, sess, task, logs });

  await assertUnboundToolUse(store, base, auth, logs);
});
