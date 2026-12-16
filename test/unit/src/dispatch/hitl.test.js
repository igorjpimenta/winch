// hitl.test.js — HTTP HITL bridge endpoints used by OpenCode and OpenClaw:
// ownership-gated open, indefinite server-side wait, cancel, and auth.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { startDispatchServer } from "../../../../src/dispatch/server.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(t, config = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-hitl-http-"));
  const store = createStore({
    dbPath: path.join(dir, "store.sqlite"),
    config: { hitlPollMs: 10, hitlHeartbeatMs: 15, hitlWaiterStaleMs: 1000, ...config },
  });
  const srv = await startDispatchServer({ store, port: 0, intervalMs: 60000 });
  t.after(async () => {
    await srv.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, base: `http://127.0.0.1:${srv.port}` };
}

function seedClaimed(store, {
  harness = "opencode",
  agent = "worker",
  session = "ses_1",
  consumerId = "c1",
} = {}) {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: agent, assigneeHarness: harness,
  });
  store.task.claim({ id: task.id, agentId: agent, harness, session, consumerId });
  return { task, harness, agent, session, consumerId };
}

function post(base, route, body, headers = {}) {
  return fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("pre-ownership HTTP open denies immediately without creating a row", async (t) => {
  const { store, base } = await setup(t);
  const res = await post(base, "/hitl/open", {
    kind: "permission",
    harness: "opencode",
    agentId: "worker",
    externalSessionId: "never-claimed",
    toolUseId: "tu-pre",
    toolName: "bash",
    input: { command: "ls" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    id: null,
    immediate: true,
    decision: {
      behavior: "deny",
      message: "claim or accept the wake before requesting tools",
      interrupt: false,
    },
  });
  assert.equal(store.hitl.list().length, 0);
});

test("owned HTTP permission waits for the operator decision and returns exact input", async (t) => {
  const { store, base } = await setup(t);
  const c = seedClaimed(store);
  const input = { command: "echo hi", nested: { b: 2, a: 1 } };
  let res = await post(base, "/hitl/open", {
    kind: "permission",
    harness: c.harness,
    agentId: c.agent,
    externalSessionId: c.session,
    consumerId: c.consumerId,
    toolUseId: "tu-1",
    toolName: "bash",
    input,
  });
  assert.equal(res.status, 200);
  const opened = await res.json();
  assert.equal(opened.immediate, false);
  assert.ok(opened.id);
  assert.equal(store.hitl.get(opened.id).status, "pending");

  const waiting = post(base, "/hitl/wait", { id: opened.id });
  await sleep(20);
  store.hitl.decidePermission({ id: opened.id, decision: "allow" });
  res = await waiting;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.decision.behavior, "allow");
  assert.deepEqual(body.decision.updatedInput, input);
  const row = store.hitl.get(opened.id);
  assert.equal(row.status, "allowed");
  assert.ok(row.consumed_at != null);
});

test("HTTP poll accepts a custom free-form answer and carries the response", async (t) => {
  const { store, base } = await setup(t);
  const c = seedClaimed(store);
  const input = {
    title: "Questions",
    questions: [{
      key: "q0",
      question: "Which color?",
      header: "Color",
      options: [{ label: "Red" }, { label: "Blue" }],
      custom: true,
      type: "string",
    }],
  };
  let res = await post(base, "/hitl/open", {
    kind: "poll",
    harness: c.harness,
    agentId: c.agent,
    externalSessionId: c.session,
    toolUseId: "frm_1",
    toolName: "question",
    input,
  });
  const opened = await res.json();
  assert.equal(opened.immediate, false);
  const waiting = post(base, "/hitl/wait", { id: opened.id });
  await sleep(20);
  store.hitl.answerPoll({
    id: opened.id,
    answers: { "Which color?": "Green" },
    response: "operator note",
  });
  res = await waiting;
  const body = await res.json();
  assert.equal(body.decision.behavior, "allow");
  assert.deepEqual(body.decision.updatedInput.answers, { "Which color?": "Green" });
  assert.equal(body.decision.updatedInput.response, "operator note");
});

test("HTTP cancel settles an active wait as cancelled", async (t) => {
  const { store, base } = await setup(t);
  const c = seedClaimed(store);
  let res = await post(base, "/hitl/open", {
    kind: "permission",
    harness: c.harness,
    agentId: c.agent,
    externalSessionId: c.session,
    toolUseId: "tu-cancel",
    toolName: "bash",
    input: { command: "ls" },
  });
  const opened = await res.json();
  const waiting = post(base, "/hitl/wait", { id: opened.id });
  await sleep(20);
  res = await post(base, "/hitl/cancel", { id: opened.id, note: "host form settled" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).cancelled, true);
  res = await waiting;
  const body = await res.json();
  assert.equal(body.decision.behavior, "deny");
  assert.equal(body.decision.interrupt, true);
  assert.equal(body.decision.message, "host form settled");
});

test("HTTP HITL endpoints require WINCH_DISPATCH_TOKEN when set", async (t) => {
  const previous = process.env.WINCH_DISPATCH_TOKEN;
  process.env.WINCH_DISPATCH_TOKEN = "secret";
  t.after(() => {
    if (previous === undefined) delete process.env.WINCH_DISPATCH_TOKEN;
    else process.env.WINCH_DISPATCH_TOKEN = previous;
  });
  const { base } = await setup(t);
  const body = { kind: "permission", harness: "opencode", agentId: "a", externalSessionId: "s", toolUseId: "u", toolName: "bash" };
  let res = await post(base, "/hitl/open", body);
  assert.equal(res.status, 401);
  res = await post(base, "/hitl/open", body, { authorization: "Bearer secret" });
  assert.equal(res.status, 200);
  res = await post(base, "/hitl/cancel", { id: "HITL-missing" });
  assert.equal(res.status, 401);
});

test("dispatch sweeper marks quiet HITL waiters waiter-lost", async (t) => {
  const { store, base } = await setup(t, { dispatchSweepMs: 20, hitlWaiterStaleMs: 10 });
  const c = seedClaimed(store);
  const res = await post(base, "/hitl/open", {
    kind: "permission",
    harness: c.harness,
    agentId: c.agent,
    externalSessionId: c.session,
    toolUseId: "tu-sweep",
    toolName: "bash",
    input: {},
  });
  const opened = await res.json();
  store.db.prepare("UPDATE hitl_requests SET heartbeat_at=?, created_at=? WHERE id=?")
    .run(Date.now() - 1000, Date.now() - 1000, opened.id);
  for (let i = 0; i < 100; i++) {
    if (store.hitl.get(opened.id).waiter_lost_at != null) break;
    await sleep(10);
  }
  assert.ok(store.hitl.get(opened.id).waiter_lost_at != null);
});
