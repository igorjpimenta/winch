import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy } from "./_helpers.js";
import {
  approvalFingerprint,
  argsHash,
  canonicalArgs,
  canonicalJson,
} from "../../../../src/store/approvals.js";

const ORIGIN = { harness: "test", agent: "agent-a", session: "sess-1" };

test("canonical args, args hash and fingerprint exclude transport keys and profile identity", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  assert.deepEqual(
    canonicalArgs({ winch_agent: "x", _meta: { a: 1 }, b: 1, a: 2 }),
    { a: 2, b: 1 },
  );
  assert.equal(argsHash({ a: 2, b: 1, winch_session: "ignored" }), argsHash({ b: 1, a: 2 }));
  const fp1 = approvalFingerprint({
    toolName: "backlog_update",
    args: { taskId: "T", winch_agent: "agent-a" },
    origin: { ...ORIGIN, profile: "worker" },
  });
  const fp2 = approvalFingerprint({
    toolName: "backlog_update",
    args: { taskId: "T", _meta: { winch: { agent: "x" } } },
    origin: ORIGIN,
  });
  assert.equal(fp1, fp2);
  const fp3 = approvalFingerprint({ toolName: "backlog_update", args: { taskId: "T" }, origin: { ...ORIGIN, session: "sess-2" } });
  assert.notEqual(fp1, fp3);
  const fp4 = approvalFingerprint({ toolName: "backlog_claim", args: { taskId: "T" }, origin: ORIGIN });
  assert.notEqual(fp1, fp4);
});

test("createPending creates a human approval task, edge and exact park; consume restores in-progress claim", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  store.task.claim({ id: task.id, agentId: "agent-a", harness: "system", session: "s1", consumerId: "c1", ownerInstance: "inst" });
  const before = store.task.get(task.id);
  const liveBefore = store.attempt.list({ itemId: task.id, live: true })[0];
  assert.equal(before.status, "in_progress");
  assert.ok(liveBefore);

  const args = { taskId: task.id, comment: "need approval" };
  const approval = store.approval.createPending({
    toolName: "backlog_update",
    args,
    origin: ORIGIN,
    targetItemId: task.id,
    serverId: "SRV-1",
  });
  assert.match(approval.id, /^APR-/);
  assert.equal(approval.status, "pending");
  assert.equal(approval.toolName, "backlog_update");
  assert.deepEqual(approval.args, args);
  assert.equal(approval.targetItemId, task.id);
  assert.equal(approval.serverId, "SRV-1");
  assert.equal(approval.originHarness, "test");
  assert.equal(approval.originAgent, "agent-a");
  assert.equal(approval.originSession, "sess-1");

  const approvalTask = store.task.get(approval.hitlItemId);
  assert.equal(approvalTask.kind, "task");
  assert.equal(approvalTask.execution_kind, "approval");
  assert.equal(approvalTask.parent_id, task.id);
  assert.equal(approvalTask.status, "ready");
  assert.equal(approvalTask.assignee_agent, "human");
  assert.equal(approvalTask.assignee_harness, "human_in_the_loop");
  assert.equal(store.state.get(approval.hitlItemId).wait, undefined);

  const parked = store.task.get(task.id);
  assert.equal(parked.status, "blocked");
  assert.equal(parked.state_json.wait.kind, "approval");
  assert.deepEqual(parked.state_json.wait.blockers, [approval.id]);
  assert.equal(parked.state_json.wait.base.status, "in_progress");
  assert.equal(parked.state_json.wait.base.liveAttempt.id, liveBefore.id);
  assert.equal(store.attempt.list({ itemId: task.id, live: true }).length, 0);
  assert.ok(store.dep.get(task.id, approval.hitlItemId));

  const decided = store.approval.decide({
    approvalId: approval.id,
    decision: "approved",
    decider: "operator",
    note: "go",
  });
  assert.equal(decided.ok, true);
  assert.equal(decided.approval.status, "approved");
  assert.equal(decided.approval.decider, "operator");
  assert.equal(decided.approval.decisionNote, "go");
  assert.equal(decided.task.status, "in_progress");
  assert.equal(store.task.get(task.id).status, "blocked");

  const consumed = store.approval.consume({
    approvalId: approval.id,
    fingerprint: approvalFingerprint({ toolName: "backlog_update", args, origin: ORIGIN }),
  });
  assert.equal(consumed.ok, true);
  assert.ok(consumed.approval.consumedAt > 0);
  assert.equal(consumed.task.status, "done");
  const restored = store.task.get(task.id);
  assert.equal(restored.status, "in_progress");
  assert.equal(restored.assignee_agent, "agent-a");
  assert.equal(restored.assignee_harness, "system");
  assert.equal(restored.state_json.wait, undefined);
  assert.equal(restored.attempt_id, before.attempt_id);
  const liveAfter = store.attempt.list({ itemId: task.id, live: true });
  assert.equal(liveAfter.length, 1);
  assert.equal(liveAfter[0].id, liveBefore.id);
  assert.equal(liveAfter[0].lease_epoch, liveBefore.lease_epoch);
  assert.equal(liveAfter[0].consumer_id, "c1");
  assert.equal(liveAfter[0].owner_instance, "inst");

  const secondConsume = store.approval.consume({ approvalId: approval.id });
  assert.equal(secondConsume.ok, false);
  assert.equal(secondConsume.reason, "already_consumed");
  assert.equal(store.approval.list().length, 1);
});

test("duplicate pending is rejected without creating another task and root/under-epic tasks are valid", (t) => {
  const store = makeStore(t);
  const { epic, story } = seedHierarchy(store);
  const args = { epic: { title: "E2" }, stories: [] };
  const root = store.approval.createPending({
    toolName: "backlog_plan",
    args,
    origin: ORIGIN,
    targetItemId: null,
    serverId: "SRV-1",
  });
  const rootTask = store.item.get(root.hitlItemId);
  assert.equal(rootTask.parent_id, null);
  assert.equal(rootTask.kind, "task");
  assert.equal(rootTask.execution_kind, "approval");
  assert.equal(rootTask.story_id, null);
  assert.equal(rootTask.epic_id, null);

  assert.throws(
    () => store.approval.createPending({
      toolName: "backlog_plan", args, origin: ORIGIN, targetItemId: null, serverId: "SRV-1",
    }),
    (err) => err.code === "approval_pending" && err.approvalId === root.id,
  );
  assert.equal(store.item.list({ kind: "task" }).filter((t) => t.parent_id === null).length, 1);

  const underEpic = store.approval.createPending({
    toolName: "backlog_assign",
    args: { id: epic.id, agent: "agent-b" },
    origin: ORIGIN,
    targetItemId: epic.id,
    serverId: "SRV-1",
  });
  assert.equal(store.item.get(underEpic.hitlItemId).parent_id, epic.id);
  assert.equal(store.item.get(epic.id).status, "blocked");

  const direct = store.task.create({
    parentId: epic.id,
    title: "epic child",
    status: "ready",
    assigned: "agent-b",
    assigneeHarness: "test",
  });
  assert.equal(direct.parent_id, epic.id);
  assert.equal(direct.story_id, null);
  assert.equal(direct.epic_id, epic.id);
  assert.equal(story.kind, "story");
});

test("deny cancels the approval task and restores the target; unparkable targets reject", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const approval = store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: task.id, comment: "x" },
    origin: ORIGIN,
    targetItemId: task.id,
    serverId: "SRV-1",
  });
  assert.equal(store.task.get(task.id).status, "blocked");
  const denied = store.approval.decide({
    approvalId: approval.id,
    decision: "denied",
    decider: "operator",
    note: "no",
  });
  assert.equal(denied.approval.status, "denied");
  assert.equal(denied.task.status, "cancelled");
  assert.equal(denied.targetRestored, true);
  assert.equal(store.task.get(task.id).status, "ready");
  assert.equal(store.task.get(task.id).state_json.wait, undefined);
  assert.equal(store.approval.consume({ approvalId: approval.id }).reason, "denied");

  assert.throws(
    () => store.approval.decide({ approvalId: approval.id, decision: "approved" }),
    (err) => err.code === "approval_already_decided",
  );

  // unparkable target: blocked on something else, done, cancelled
  const blocked = store.task.create({
    storyId: story.id, title: "blocked", status: "ready",
    assigned: "agent-b", assigneeHarness: "test",
  });
  store.task.update(blocked.id, { status: "blocked", actor: "system", note: "manual" });
  assert.throws(
    () => store.approval.createPending({
      toolName: "backlog_update", args: { taskId: blocked.id }, origin: ORIGIN,
      targetItemId: blocked.id, serverId: "SRV-1",
    }),
    (err) => err.code === "approval_target_unparkable",
  );
  const done = store.task.create({ storyId: story.id, title: "done", status: "done" });
  assert.throws(
    () => store.approval.createPending({
      toolName: "backlog_update", args: { taskId: done.id }, origin: ORIGIN,
      targetItemId: done.id, serverId: "SRV-1",
    }),
    (err) => err.code === "approval_target_unparkable",
  );
  assert.throws(
    () => store.approval.createPending({
      toolName: "backlog_update", args: { taskId: "ITM-missing" }, origin: ORIGIN,
      targetItemId: "ITM-missing", serverId: "SRV-1",
    }),
    (err) => err.code === "approval_target_not_found",
  );
  assert.equal(store.approval.list().length, 1);
});

test("overlapping asks join one park and restore exact state only after the last decision", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.task.claim({ id: task.id, agentId: "agent-a", harness: "system", session: "s1" });
  const first = store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: task.id, comment: "one" },
    origin: ORIGIN,
    targetItemId: task.id,
    serverId: "SRV-1",
  });
  const second = store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: task.id, comment: "two" },
    origin: ORIGIN,
    targetItemId: task.id,
    serverId: "SRV-1",
  });
  const wait = store.task.get(task.id).state_json.wait;
  assert.deepEqual(wait.blockers, [first.id, second.id]);
  assert.equal(wait.base.status, "in_progress");

  store.approval.decide({ approvalId: first.id, decision: "denied", decider: "op" });
  const stillParked = store.task.get(task.id);
  assert.equal(stillParked.status, "blocked");
  assert.deepEqual(stillParked.state_json.wait.blockers, [second.id]);

  store.approval.decide({ approvalId: second.id, decision: "approved", decider: "op" });
  assert.equal(store.approval.consume({ approvalId: second.id }).ok, true);
  const restored = store.task.get(task.id);
  assert.equal(restored.status, "in_progress");
  assert.equal(restored.state_json.wait, undefined);
  assert.equal(store.attempt.list({ itemId: task.id, live: true }).length, 1);
  // Neither approval closure auto-dones anything else.
  assert.equal(store.task.get(first.hitlItemId).status, "cancelled");
  assert.equal(store.task.get(second.hitlItemId).status, "done");
});

test("runtime endpoint rows upsert, list and remove by id", (t) => {
  const store = makeStore(t);
  const row = store.runtimeEndpoint.upsert({
    id: "SRV-1",
    baseUrl: "http://127.0.0.1:1234",
    token: "secret",
    pid: 42,
    startedAt: 100,
  });
  assert.deepEqual(row, {
    id: "SRV-1",
    baseUrl: "http://127.0.0.1:1234",
    token: "secret",
    pid: 42,
    startedAt: 100,
  });
  store.runtimeEndpoint.upsert({ id: "SRV-1", baseUrl: "http://127.0.0.1:2345", token: "secret2", pid: 43, startedAt: 200 });
  assert.equal(store.runtimeEndpoint.list().length, 1);
  assert.equal(store.runtimeEndpoint.get("SRV-1").baseUrl, "http://127.0.0.1:2345");
  assert.equal(store.runtimeEndpoint.remove("SRV-1"), true);
  assert.equal(store.runtimeEndpoint.get("SRV-1"), null);
  assert.equal(store.runtimeEndpoint.remove("SRV-1"), false);
});
