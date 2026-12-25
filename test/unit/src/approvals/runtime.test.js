import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy } from "../store/_helpers.js";
import {
  createApprovalBroker,
  extractApprovalTarget,
  notifyApprovalDecision,
  processApprovalGate,
} from "../../../../src/approvals/runtime.js";

const ORIGIN = { harness: "test", agent: "agent-a", session: "sess-1" };

async function waitFor(fn, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

function bodyOf(result) {
  return JSON.parse(result.content[0].text);
}

test("broker registers waiters, notifies all of them once, counts and closes", async () => {
  const broker = createApprovalBroker();
  const a1 = broker.register("APR-1");
  const a2 = broker.register("APR-1");
  assert.equal(broker.waiterCount("APR-1"), 2);
  assert.equal(broker.waiterCount(), 2);
  const outcome = broker.notify("APR-1");
  assert.equal(outcome.notified, true);
  assert.equal(outcome.waiters, 2);
  assert.deepEqual(await a1.promise, { type: "notified", approvalId: "APR-1" });
  assert.deepEqual(await a2.promise, { type: "notified", approvalId: "APR-1" });
  assert.equal(broker.notify("APR-1").notified, false);
  assert.equal(broker.waiterCount(), 0);

  const aborted = new AbortController();
  const a3 = broker.register("APR-2", { signal: aborted.signal });
  aborted.abort();
  assert.deepEqual(await a3.promise, { type: "aborted", approvalId: "APR-2" });
  assert.equal(broker.waiterCount(), 0);

  const a4 = broker.register("APR-3");
  broker.close();
  assert.deepEqual(await a4.promise, { type: "closed", approvalId: "APR-3" });
  assert.equal(broker.waiterCount(), 0);
});

test("extractApprovalTarget checks top-level keys in order then nested args", (t) => {
  const store = makeStore(t);
  const { epic, story, task } = seedHierarchy(store);
  assert.equal(extractApprovalTarget(store, {
    taskId: task.id, itemId: story.id, id: epic.id,
  }), task.id);
  assert.equal(extractApprovalTarget(store, {
    taskId: "ITM-missing", itemId: story.id, id: epic.id,
  }), story.id);
  assert.equal(extractApprovalTarget(store, { id: epic.id, storyId: story.id }), epic.id);
  assert.equal(extractApprovalTarget(store, { storyId: story.id, epicId: epic.id }), story.id);
  assert.equal(extractApprovalTarget(store, { epicId: epic.id }), epic.id);
  assert.equal(extractApprovalTarget(store, { args: { taskId: task.id } }), task.id);
  assert.equal(extractApprovalTarget(store, {
    epicId: "ITM-missing", args: { epicId: epic.id },
  }), epic.id);
  assert.equal(extractApprovalTarget(store, {
    args: { taskId: task.id }, capability: { taskId: task.id },
  }), task.id);
  assert.equal(extractApprovalTarget(store, { args: { taskId: "ITM-missing" } }), null);
  assert.equal(extractApprovalTarget(store, { taskId: 42 }), null);
  assert.equal(extractApprovalTarget(store, null), null);
});

test("ask gate creates approval, parks target and proceeds once after approve notification", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.task.claim({ id: task.id, agentId: "agent-a", harness: "system", session: "s1" });
  const broker = createApprovalBroker();
  const args = { taskId: task.id, comment: "need approval", winch_agent: "ignored" };
  const gatePromise = processApprovalGate({
    store, broker, serverId: "SRV-1", toolName: "backlog_update", args, origin: ORIGIN,
  });
  assert.equal(await waitFor(() => broker.waiterCount() === 1), true);
  const pending = store.approval.list({ status: "pending" })[0];
  assert.ok(pending);
  assert.equal(store.task.get(task.id).status, "blocked");
  assert.equal(store.task.get(pending.hitlItemId).status, "ready");
  assert.equal(store.task.get(pending.hitlItemId).parent_id, task.id);
  assert.equal(store.attempt.list({ itemId: task.id, live: true }).length, 0);

  store.approval.decide({ approvalId: pending.id, decision: "approved", decider: "operator", note: "go" });
  assert.equal(store.task.get(pending.hitlItemId).status, "in_progress");
  assert.equal(store.task.get(task.id).status, "blocked");
  const notify = broker.notify(pending.id);
  assert.equal(notify.notified, true);
  const outcome = await gatePromise;
  assert.equal(outcome.action, "proceed");
  assert.equal(outcome.approval.status, "approved");
  assert.ok(outcome.approval.consumedAt > 0);
  assert.equal(store.task.get(pending.hitlItemId).status, "done");
  const restored = store.task.get(task.id);
  assert.equal(restored.status, "in_progress");
  assert.equal(restored.assignee_agent, "agent-a");
  assert.equal(store.attempt.list({ itemId: task.id, live: true }).length, 1);
  assert.equal(store.approval.list().length, 1);
});

test("duplicate pending rejects with existing id without task/park/wait and ignores transport keys", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const broker = createApprovalBroker();
  const args = { taskId: task.id, comment: "same" };
  const first = processApprovalGate({
    store, broker, serverId: "SRV-1", toolName: "backlog_update", args, origin: ORIGIN,
  });
  assert.equal(await waitFor(() => broker.waiterCount() === 1), true);
  const pending = store.approval.list({ status: "pending" })[0];

  const duplicate = await processApprovalGate({
    store,
    broker,
    serverId: "SRV-1",
    toolName: "backlog_update",
    args: { ...args, winch_agent: "other", _meta: { profile: "ignored" } },
    origin: ORIGIN,
  });
  assert.equal(duplicate.action, "reject");
  assert.equal(duplicate.result.isError, true);
  const payload = bodyOf(duplicate.result);
  assert.equal(payload.status, "approval_pending");
  assert.equal(payload.approvalId, pending.id);
  assert.equal(payload.hitlItemId, pending.hitlItemId);
  assert.equal(store.approval.list().length, 1);
  assert.equal(store.item.list({ kind: "task" }).length, 2);
  assert.deepEqual(store.task.get(task.id).state_json.wait.blockers, [pending.id]);
  assert.equal(broker.waiterCount(), 1);

  store.approval.decide({ approvalId: pending.id, decision: "denied", decider: "operator", note: "no" });
  broker.notify(pending.id);
  const outcome = await first;
  assert.equal(outcome.action, "reject");
  const denied = bodyOf(outcome.result);
  assert.equal(denied.status, "approval_denied");
  assert.equal(denied.approvalId, pending.id);
  assert.equal(denied.decision, "denied");
  assert.equal(denied.decider, "operator");
  assert.equal(denied.note, "no");
  assert.equal(store.task.get(pending.hitlItemId).status, "cancelled");
  assert.equal(store.task.get(task.id).status, "ready");
});

test("disconnect leaves pending intact; approved-unconsumed retry consumes exactly once", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.task.claim({ id: task.id, agentId: "agent-a", harness: "system", session: "s1" });
  const broker = createApprovalBroker();
  const args = { taskId: task.id, comment: "retry me" };
  const controller = new AbortController();
  const first = processApprovalGate({
    store, broker, serverId: "SRV-1", toolName: "backlog_update", args,
    origin: ORIGIN, signal: controller.signal,
  });
  assert.equal(await waitFor(() => broker.waiterCount() === 1), true);
  const pending = store.approval.list({ status: "pending" })[0];
  controller.abort();
  const aborted = await first;
  assert.equal(aborted.action, "reject");
  assert.equal(bodyOf(aborted.result).code, "request_aborted");
  assert.equal(store.approval.get(pending.id).status, "pending");
  assert.equal(store.task.get(task.id).status, "blocked");
  assert.equal(broker.waiterCount(), 0);

  store.approval.decide({ approvalId: pending.id, decision: "approved", decider: "operator" });
  assert.equal(store.task.get(pending.hitlItemId).status, "in_progress");
  assert.equal(store.task.get(task.id).status, "blocked");
  const retry = await processApprovalGate({
    store, broker, serverId: "SRV-2", toolName: "backlog_update", args, origin: ORIGIN,
  });
  assert.equal(retry.action, "proceed");
  assert.equal(retry.approval.id, pending.id);
  assert.ok(store.approval.get(pending.id).consumedAt > 0);
  assert.equal(store.approval.get(pending.id).serverId, "SRV-1");
  assert.equal(store.task.get(task.id).status, "in_progress");
  assert.equal(store.attempt.list({ itemId: task.id, live: true }).length, 1);

  const againController = new AbortController();
  const again = processApprovalGate({
    store, broker, serverId: "SRV-2", toolName: "backlog_update", args,
    origin: ORIGIN, signal: againController.signal,
  });
  assert.equal(await waitFor(() => broker.waiterCount() === 1), true);
  const second = store.approval.list({ status: "pending" }).find((row) => row.id !== pending.id);
  assert.ok(second);
  assert.equal(store.approval.list().length, 2);
  againController.abort();
  assert.equal((await again).action, "reject");
});

test("different origins do not share approval fingerprints and overlap one park", async (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const broker = createApprovalBroker();
  const args = { taskId: task.id, comment: "overlap" };
  const c1 = new AbortController();
  const c2 = new AbortController();
  const first = processApprovalGate({
    store, broker, serverId: "SRV-1", toolName: "backlog_update", args,
    origin: ORIGIN, signal: c1.signal,
  });
  assert.equal(await waitFor(() => broker.waiterCount() === 1), true);
  const second = processApprovalGate({
    store, broker, serverId: "SRV-1", toolName: "backlog_update", args,
    origin: { ...ORIGIN, session: "sess-2" }, signal: c2.signal,
  });
  assert.equal(await waitFor(() => broker.waiterCount() === 2), true);
  const pending = store.approval.list({ status: "pending" });
  assert.equal(pending.length, 2);
  assert.deepEqual(
    store.task.get(task.id).state_json.wait.blockers.sort(),
    pending.map((row) => row.id).sort(),
  );
  assert.equal(store.task.get(task.id).state_json.wait.base.status, "ready");
  c1.abort();
  c2.abort();
  await Promise.all([first, second]);
});

test("unparkable target rejects without creating approval; root approval task and broker close work", async (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const blocked = store.task.create({
    storyId: story.id, title: "blocked", status: "ready",
    assigned: "agent-b", assigneeHarness: "test",
  });
  store.task.update(blocked.id, { status: "blocked", actor: "system", note: "manual" });
  const broker = createApprovalBroker();
  const rejected = await processApprovalGate({
    store, broker, serverId: "SRV-1", toolName: "backlog_update",
    args: { taskId: blocked.id }, origin: ORIGIN,
  });
  assert.equal(rejected.action, "reject");
  const payload = bodyOf(rejected.result);
  assert.equal(payload.code, "approval_target_unparkable");
  assert.equal(payload.targetItemId, blocked.id);
  assert.equal(store.approval.list().length, 0);
  assert.equal(store.task.get(blocked.id).status, "blocked");

  const rootPrompt = processApprovalGate({
    store, broker, serverId: "SRV-1", toolName: "backlog_plan",
    args: { epic: { title: "new" }, stories: [] }, origin: ORIGIN,
  });
  assert.equal(await waitFor(() => broker.waiterCount() === 1), true);
  const root = store.approval.list({ status: "pending" })[0];
  assert.equal(root.targetItemId, null);
  const rootTask = store.task.get(root.hitlItemId);
  assert.equal(rootTask.parent_id, null);
  assert.equal(rootTask.execution_kind, "approval");
  broker.close();
  const closed = await rootPrompt;
  assert.equal(closed.action, "reject");
  assert.equal(bodyOf(closed.result).code, "server_closed");
  assert.equal(store.approval.get(root.id).status, "pending");
  assert.equal(store.task.get(task.id).status, "ready");
});

test("notifyApprovalDecision treats no endpoint, refusal and no waiter as success and retries real failures", async (t) => {
  const store = makeStore(t);
  assert.deepEqual(
    await notifyApprovalDecision({ store, approvalId: "APR-1", fetchImpl: () => { throw new Error("must not fetch"); } }),
    { ok: true, notified: false, reason: "no_endpoint" },
  );
  store.runtimeEndpoint.upsert({
    id: "SRV-1", baseUrl: "http://127.0.0.1:9", token: "tok", pid: 1, startedAt: 1,
  });
  const calls = [];
  const refused = await notifyApprovalDecision({
    store,
    approvalId: "APR-1",
    serverId: "SRV-1",
    retries: 2,
    retryDelayMs: 1,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const err = new Error("connect ECONNREFUSED");
      err.code = "ECONNREFUSED";
      throw err;
    },
  });
  assert.equal(refused.ok, true);
  assert.equal(refused.reason, "connection_refused");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:9/internal/approvals/notify");
  assert.equal(calls[0].init.headers.authorization, "Bearer tok");

  const noWaiter = await notifyApprovalDecision({
    store,
    approvalId: "APR-1",
    serverId: "SRV-1",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, notified: false, waiters: 0 }) }),
  });
  assert.equal(noWaiter.ok, true);
  assert.equal(noWaiter.notified, false);
  assert.equal(noWaiter.reason, "no_waiter");

  const notified = await notifyApprovalDecision({
    store,
    approvalId: "APR-1",
    serverId: "SRV-1",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, notified: true, waiters: 1 }) }),
  });
  assert.equal(notified.ok, true);
  assert.equal(notified.notified, true);
  assert.equal(notified.waiters, 1);

  let attempts = 0;
  const httpError = await notifyApprovalDecision({
    store,
    approvalId: "APR-1",
    serverId: "SRV-1",
    retries: 3,
    retryDelayMs: 1,
    fetchImpl: async () => {
      attempts += 1;
      return { ok: false, status: 503, json: async () => ({ error: "down" }) };
    },
  });
  assert.equal(attempts, 3);
  assert.equal(httpError.ok, false);
  assert.equal(httpError.reason, "http_error");
  assert.equal(httpError.status, 503);

  let networkAttempts = 0;
  const networkError = await notifyApprovalDecision({
    store,
    approvalId: "APR-1",
    serverId: "SRV-1",
    retries: 2,
    retryDelayMs: 1,
    fetchImpl: async () => {
      networkAttempts += 1;
      throw new Error("socket hang up");
    },
  });
  assert.equal(networkAttempts, 2);
  assert.equal(networkError.ok, false);
  assert.equal(networkError.reason, "notify_failed");

  assert.deepEqual(
    await notifyApprovalDecision({ store, approvalId: "APR-1", serverId: "SRV-missing", fetchImpl: async () => { throw new Error("must not fetch"); } }),
    { ok: true, notified: false, reason: "no_endpoint" },
  );
});
