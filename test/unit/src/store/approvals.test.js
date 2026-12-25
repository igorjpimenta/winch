import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { makeStore, seedHierarchy, tempDb } from "./_helpers.js";
import { createStore } from "../../../../src/store/index.js";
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


function configuredStore(t, config) {
  const { dir, dbPath } = tempDb();
  const store = createStore({ dbPath, config });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function seedOwnerTarget(store, { route = "opencode", owner = "planner" } = {}) {
  const epic = store.epic.create({ title: "Owned epic", createdBy: owner });
  if (route) {
    store.db.prepare("UPDATE item_state SET assignee_harness=?, assignee_agent=? WHERE item_id=?")
      .run(route, owner, epic.id);
    store.webhook.upsert({
      topic: "dispatch", id: `wh-${route}`, harness: route,
      url: "http://127.0.0.1:1/wake", bearer: "tok",
    });
  }
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: "agent-a", assigneeHarness: "test",
  });
  store.task.claim({ id: task.id, agentId: "agent-a", harness: "test", session: "s1" });
  return { epic, story, task };
}

function createOwnerApproval(store, task, { at = 1000, comment = "need approval" } = {}) {
  return store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: task.id, comment },
    origin: ORIGIN,
    targetItemId: task.id,
    serverId: "SRV-1",
    at,
  });
}

test("owner-stage approval queues a poll wake, keeps the carrier internal and needs owner confidence to finalize", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  const approval = createOwnerApproval(store, task, { at: 1000 });
  assert.equal(approval.stage, "owner");
  assert.equal(approval.ownerAgent, "planner");
  assert.equal(approval.ownerHarness, "opencode");
  assert.equal(approval.confidenceThreshold, 0.8);
  assert.equal(approval.expiresAt, 601000);
  const carrier = store.task.get(approval.hitlItemId);
  assert.equal(carrier.status, "backlog");
  assert.equal(carrier.assignee_agent, "planner");
  assert.equal(carrier.assignee_harness, "opencode");
  assert.equal(carrier.parent_id, task.id);
  const queued = store.admission.queued("opencode", 1000);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, "poll");
  assert.equal(queued[0].item_id, approval.hitlItemId);
  assert.equal(queued[0].agent_id, "planner");
  const events = store.event.listFor(approval.hitlItemId).map((e) => e.kind);
  assert.ok(events.includes("approval.polled"));

  assert.throws(
    () => store.approval.answer({
      approvalId: approval.id, agent: "agent-a", decision: "approve", confidence: 0.9, at: 1500,
    }),
    (err) => err.code === "approval_not_owner",
  );
  assert.throws(
    () => store.approval.decide({ approvalId: approval.id, decision: "approved", decider: "operator", at: 1500 }),
    (err) => err.code === "approval_not_human_stage",
  );

  const decided = store.approval.answer({
    approvalId: approval.id, agent: "planner", decision: "approve",
    confidence: 0.8, note: "owner ok", at: 2000,
  });
  assert.equal(decided.final, true);
  assert.equal(decided.escalated, false);
  assert.equal(decided.outcome, "approved");
  assert.equal(decided.reason, "owner_decision");
  assert.equal(decided.targetRestored, false);
  assert.equal(decided.approval.status, "approved");
  assert.equal(decided.approval.stage, "resolved");
  assert.equal(decided.approval.decider, "planner");
  assert.equal(decided.approval.decisionNote, "owner ok");
  assert.equal(decided.approval.ownerDecision, "approved");
  assert.equal(decided.approval.ownerConfidence, 0.8);
  assert.equal(decided.approval.ownerAnsweredAt, 2000);
  assert.equal(decided.approval.expiresAt, null);
  assert.equal(decided.task.status, "in_progress");
  assert.equal(store.task.get(task.id).status, "blocked");
  const admissions = store.db.prepare("SELECT * FROM admission_queue WHERE item_id=?").all(approval.hitlItemId);
  assert.equal(admissions.length, 1);
  assert.ok(admissions[0].ended_at != null);
  assert.equal(admissions[0].status, "done");

  const consumed = store.approval.consume({
    approvalId: approval.id,
    fingerprint: approvalFingerprint({
      toolName: "backlog_update", args: { taskId: task.id, comment: "need approval" }, origin: ORIGIN,
    }),
    at: 3000,
  });
  assert.equal(consumed.ok, true);
  assert.equal(store.task.get(task.id).status, "in_progress");
  assert.equal(store.task.get(approval.hitlItemId).status, "done");
});

test("owner deny at or above threshold is final and restores the target", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  const approval = createOwnerApproval(store, task, { at: 1000 });
  const decided = store.approval.answer({
    approvalId: approval.id, agent: "planner", decision: "deny",
    confidence: 0.85, note: "not safe", at: 2000,
  });
  assert.equal(decided.final, true);
  assert.equal(decided.outcome, "denied");
  assert.equal(decided.targetRestored, true);
  assert.equal(decided.approval.status, "denied");
  assert.equal(decided.approval.stage, "resolved");
  assert.equal(decided.approval.decider, "planner");
  assert.equal(decided.task.status, "cancelled");
  assert.equal(store.task.get(task.id).status, "in_progress");
  assert.equal(store.task.get(task.id).state_json.wait, undefined);
  assert.equal(store.approval.consume({ approvalId: approval.id }).reason, "denied");
  assert.throws(
    () => store.approval.answer({
      approvalId: approval.id, agent: "planner", decision: "approve", confidence: 0.9, at: 3000,
    }),
    (err) => err.code === "approval_already_decided",
  );
});

test("low confidence escalates to a human; the human decision returns to the owner in mirror stage", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  const approval = createOwnerApproval(store, task, { at: 1000 });
  const low = store.approval.answer({
    approvalId: approval.id, agent: "planner", decision: "approve",
    confidence: 0.5, note: "unsure", at: 2000,
  });
  assert.equal(low.final, false);
  assert.equal(low.escalated, true);
  assert.equal(low.outcome, "escalated");
  assert.equal(low.reason, "low_confidence");
  assert.equal(low.approval.status, "pending");
  assert.equal(low.approval.stage, "human");
  assert.equal(low.approval.ownerDecision, "approved");
  assert.equal(low.approval.ownerConfidence, 0.5);
  assert.equal(low.approval.escalationReason, "low_confidence");
  assert.equal(low.approval.escalatedAt, 2000);
  assert.equal(low.approval.expiresAt, null);
  assert.equal(low.approval.humanDecision, null);
  const carrier = store.task.get(approval.hitlItemId);
  assert.equal(carrier.status, "ready");
  assert.equal(carrier.assignee_agent, "human");
  assert.equal(carrier.assignee_harness, "human_in_the_loop");
  assert.equal(store.task.get(task.id).status, "blocked");
  const firstAdmission = store.db.prepare("SELECT * FROM admission_queue WHERE item_id=?").get(approval.hitlItemId);
  assert.ok(firstAdmission.ended_at != null);
  assert.equal(firstAdmission.status, "done");
  assert.throws(
    () => store.approval.answer({
      approvalId: approval.id, agent: "planner", decision: "approve", confidence: 0.9, at: 2500,
    }),
    (err) => err.code === "approval_not_owner_stage",
  );

  const human = store.approval.decide({
    approvalId: approval.id, decision: "approved", decider: "operator", note: "human yes", at: 4000,
  });
  assert.equal(human.mirrorRequired, true);
  assert.equal(human.reWoken.agent, "planner");
  assert.equal(human.reWoken.harness, "opencode");
  assert.ok(human.reWoken.admissionId);
  assert.equal(human.approval.status, "pending");
  assert.equal(human.approval.stage, "mirror");
  assert.equal(human.approval.humanDecision, "approved");
  assert.equal(human.approval.humanDecider, "operator");
  assert.equal(human.approval.humanNote, "human yes");
  assert.equal(human.approval.humanDecidedAt, 4000);
  assert.equal(human.approval.expiresAt, 604000);
  assert.equal(human.targetRestored, false);
  const mirroredCarrier = store.task.get(approval.hitlItemId);
  assert.equal(mirroredCarrier.status, "backlog");
  assert.equal(mirroredCarrier.assignee_agent, "planner");
  assert.equal(mirroredCarrier.assignee_harness, "opencode");
  const queued = store.admission.queued("opencode", 4000);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, "poll");
  assert.equal(queued[0].item_id, approval.hitlItemId);
  assert.equal(queued[0].agent_id, "planner");
  assert.equal(queued[0].id, human.reWoken.admissionId);

  assert.throws(
    () => store.approval.answer({
      approvalId: approval.id, agent: "planner", decision: "deny", confidence: 0.9, at: 5000,
    }),
    (err) => err.code === "approval_decision_conflict" && err.expected === "approved",
  );
  assert.equal(store.approval.get(approval.id).stage, "mirror");

  const mirrored = store.approval.answer({
    approvalId: approval.id, agent: "planner", decision: "approve",
    note: "mirrored", at: 5100,
  });
  assert.equal(mirrored.final, true);
  assert.equal(mirrored.humanMirror, true);
  assert.equal(mirrored.outcome, "approved");
  assert.equal(mirrored.reason, "human_mirror");
  assert.equal(mirrored.approval.status, "approved");
  assert.equal(mirrored.approval.stage, "resolved");
  assert.equal(mirrored.approval.decider, "operator");
  assert.equal(mirrored.approval.decisionNote, "human yes");
  assert.equal(mirrored.approval.ownerDecision, "approved");
  assert.equal(mirrored.approval.ownerConfidence, null);
  assert.equal(mirrored.approval.ownerNote, "mirrored");
  assert.equal(mirrored.approval.ownerAnsweredAt, 5100);
  assert.equal(store.task.get(approval.hitlItemId).status, "in_progress");
  assert.equal(store.task.get(task.id).status, "blocked");
  const mirrorAdmission = store.admission.get(human.reWoken.admissionId);
  assert.ok(mirrorAdmission.ended_at != null);
  assert.equal(mirrorAdmission.status, "done");
  assert.equal(store.approval.consume({
    approvalId: approval.id,
    fingerprint: approvalFingerprint({
      toolName: "backlog_update", args: { taskId: task.id, comment: "need approval" }, origin: ORIGIN,
    }),
  }).ok, true);
  assert.equal(store.task.get(task.id).status, "in_progress");
});

test("explicit escalate and needsHuman defer the owner poll without confidence", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  const approval = createOwnerApproval(store, task, { at: 1000 });
  const escalated = store.approval.answer({
    approvalId: approval.id, agent: "planner", decision: "escalate",
    note: "ambiguous destructive action", at: 2000,
  });
  assert.equal(escalated.final, false);
  assert.equal(escalated.escalated, true);
  assert.equal(escalated.outcome, "escalated");
  assert.equal(escalated.reason, "owner_escalated");
  assert.equal(escalated.approval.stage, "human");
  assert.equal(escalated.approval.ownerDecision, null);
  assert.equal(escalated.approval.ownerConfidence, null);
  assert.equal(escalated.approval.escalationReason, "owner_escalated");
  assert.equal(store.task.get(approval.hitlItemId).assignee_agent, "human");

  const second = createOwnerApproval(store, task, { at: 3000, comment: "needs human" });
  const flagged = store.approval.answer({
    approvalId: second.id, agent: "planner", decision: "approve", confidence: 0.99,
    needsHuman: true, note: "reversible but ask", at: 3500,
  });
  assert.equal(flagged.reason, "owner_escalated");
  assert.equal(flagged.approval.ownerDecision, "approved");
  assert.equal(flagged.approval.ownerConfidence, 0.99);
  assert.equal(flagged.approval.stage, "human");
  assert.throws(
    () => store.approval.decide({ approvalId: second.id, decision: "escalate", decider: "operator" }),
    (err) => err.code === "approval_invalid_decision",
  );
});

test("risk gate escalates approved destructive calls but keeps deny and safe calls final", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  const drop = store.approval.createPending({
    toolName: "backlog_drop",
    args: { id: task.id, reason: "cleanup" },
    origin: ORIGIN, targetItemId: task.id, serverId: "SRV-1", at: 1000,
  });
  const gated = store.approval.answer({
    approvalId: drop.id, agent: "planner", decision: "approve", confidence: 0.95, at: 2000,
  });
  assert.equal(gated.final, false);
  assert.equal(gated.reason, "risk_gate");
  assert.equal(gated.risk.requiresHuman, true);
  assert.equal(gated.approval.stage, "human");
  assert.equal(gated.approval.escalationReason, "risk_gate");

  const secondTask = store.task.create({
    storyId: task.story_id ?? store.item.get(task.id).story_id, title: "T2", status: "ready",
    assigned: "agent-a", assigneeHarness: "test",
  });
  store.task.claim({ id: secondTask.id, agentId: "agent-a", harness: "test", session: "s2" });
  const drop2 = store.approval.createPending({
    toolName: "backlog_drop",
    args: { id: secondTask.id },
    origin: ORIGIN, targetItemId: secondTask.id, serverId: "SRV-1", at: 3000,
  });
  const denied = store.approval.answer({
    approvalId: drop2.id, agent: "planner", decision: "deny", confidence: 0.9, at: 4000,
  });
  assert.equal(denied.final, true);
  assert.equal(denied.outcome, "denied");
  assert.equal(denied.reason, "owner_decision");

  const offStore = configuredStore(t, { approvalRiskGate: false });
  const { task: offTask } = seedOwnerTarget(offStore);
  const offApproval = offStore.approval.createPending({
    toolName: "backlog_drop",
    args: { id: offTask.id },
    origin: ORIGIN, targetItemId: offTask.id, serverId: "SRV-1", at: 1000,
  });
  const allowed = offStore.approval.answer({
    approvalId: offApproval.id, agent: "planner", decision: "approve", confidence: 0.95, at: 2000,
  });
  assert.equal(allowed.final, true);
  assert.equal(allowed.outcome, "approved");
  assert.equal(allowed.approval.stage, "resolved");
});

test("risk gate reads capability verb metadata and escalates non-dry-run prune", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  const prune = store.approval.createPending({
    toolName: "backlog_capability_admin",
    args: { capability: "repo", verb: "prune", args: { dryRun: false, force: true }, itemId: task.id },
    origin: ORIGIN, targetItemId: task.id, serverId: "SRV-1", at: 1000,
  });
  const gated = store.approval.answer({
    approvalId: prune.id, agent: "planner", decision: "approve", confidence: 0.99, at: 2000,
  });
  assert.equal(gated.final, false);
  assert.equal(gated.reason, "risk_gate");
  assert.deepEqual(gated.risk, { level: "destructive", flags: ["prune", "force"], requiresHuman: true });
  assert.equal(gated.approval.stage, "human");
  assert.equal(gated.approval.escalationReason, "risk_gate");
});

test("mirror TTL expiry finalizes with the human decision and releases the poll", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  const approval = createOwnerApproval(store, task, { at: 1000 });
  store.approval.answer({
    approvalId: approval.id, agent: "planner", decision: "approve", confidence: 0.4, at: 2000,
  });
  const human = store.approval.decide({
    approvalId: approval.id, decision: "denied", decider: "operator", note: "human no", at: 3000,
  });
  assert.equal(human.mirrorRequired, true);
  assert.equal(store.approval.expireStale({ at: human.approval.expiresAt - 1 }).length, 0);
  const expired = store.approval.expireStale({ at: human.approval.expiresAt });
  assert.equal(expired.length, 1);
  assert.equal(expired[0].changed, true);
  assert.equal(expired[0].final, true);
  assert.equal(expired[0].reason, "ttl");
  assert.equal(expired[0].outcome, "denied");
  assert.equal(expired[0].targetRestored, true);
  const final = store.approval.get(approval.id);
  assert.equal(final.status, "denied");
  assert.equal(final.stage, "resolved");
  assert.equal(final.decider, "operator");
  assert.equal(final.decisionNote, "human no");
  assert.equal(final.ownerDecision, "approved");
  assert.equal(final.ownerConfidence, 0.4);
  assert.equal(store.task.get(approval.hitlItemId).status, "cancelled");
  assert.equal(store.task.get(task.id).status, "in_progress");
  const admission = store.admission.get(human.reWoken.admissionId);
  assert.ok(admission.ended_at != null);
  assert.equal(store.approval.expire({ approvalId: approval.id, at: human.approval.expiresAt }).changed, false);
  assert.throws(
    () => store.approval.answer({
      approvalId: approval.id, agent: "planner", decision: "deny", at: human.approval.expiresAt + 1,
    }),
    (err) => err.code === "approval_already_decided",
  );
});

test("owner TTL expiry escalates to a human and can still mirror after the human decides", (t) => {
  const store = configuredStore(t, { approvalPollTtlMs: 1000 });
  const { task } = seedOwnerTarget(store);
  const approval = createOwnerApproval(store, task, { at: 1000 });
  assert.equal(approval.expiresAt, 2000);
  assert.equal(store.approval.expireStale({ at: 1999 }).length, 0);
  const escalated = store.approval.expireStale({ at: 2000 });
  assert.equal(escalated.length, 1);
  assert.equal(escalated[0].changed, true);
  assert.equal(escalated[0].final, false);
  assert.equal(escalated[0].escalated, true);
  assert.equal(escalated[0].reason, "ttl");
  const row = store.approval.get(approval.id);
  assert.equal(row.status, "pending");
  assert.equal(row.stage, "human");
  assert.equal(row.escalationReason, "ttl");
  assert.equal(row.escalatedAt, 2000);
  assert.equal(row.expiresAt, null);
  assert.equal(store.task.get(approval.hitlItemId).status, "ready");
  assert.equal(store.task.get(approval.hitlItemId).assignee_agent, "human");
  assert.equal(store.task.get(task.id).status, "blocked");
  const admission = store.db.prepare("SELECT * FROM admission_queue WHERE item_id=?").get(approval.hitlItemId);
  assert.ok(admission.ended_at != null);
  assert.equal(store.approval.expire({ approvalId: approval.id, at: 2000 }).changed, false);

  const human = store.approval.decide({
    approvalId: approval.id, decision: "approved", decider: "operator", note: "unblock", at: 3000,
  });
  assert.equal(human.mirrorRequired, true);
  assert.equal(human.approval.expiresAt, 4000);
  const mirrored = store.approval.answer({
    approvalId: approval.id, agent: "planner", decision: "approve", at: 3500,
  });
  assert.equal(mirrored.final, true);
  assert.equal(mirrored.outcome, "approved");
  assert.equal(store.approval.consume({
    approvalId: approval.id,
    fingerprint: approvalFingerprint({
      toolName: "backlog_update", args: { taskId: task.id, comment: "need approval" }, origin: ORIGIN,
    }),
  }).ok, true);
  assert.equal(store.task.get(task.id).status, "in_progress");
});

test("no owner route at creation or decision falls back to a final human decision", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  store.webhook.disable({ topic: "dispatch", id: "wh-opencode" });
  const noRoute = createOwnerApproval(store, task, { at: 1000 });
  assert.equal(noRoute.stage, "human");
  assert.equal(noRoute.ownerAgent, "planner");
  assert.equal(noRoute.ownerHarness, "opencode");
  assert.equal(noRoute.escalationReason, "no_route");
  assert.equal(noRoute.escalatedAt, 1000);
  assert.equal(noRoute.expiresAt, null);
  assert.equal(store.task.get(noRoute.hitlItemId).status, "ready");
  assert.equal(store.task.get(noRoute.hitlItemId).assignee_agent, "human");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM admission_queue WHERE item_id=?").get(noRoute.hitlItemId).n, 0);
  const denied = store.approval.decide({
    approvalId: noRoute.id, decision: "denied", decider: "operator", note: "no route no", at: 2000,
  });
  assert.equal(denied.mirrorRequired, false);
  assert.equal(denied.reWoken, null);
  assert.equal(denied.targetRestored, true);
  assert.equal(denied.approval.status, "denied");
  assert.equal(denied.approval.stage, "resolved");
  assert.equal(store.task.get(task.id).status, "in_progress");
  assert.equal(store.task.get(noRoute.hitlItemId).status, "cancelled");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM admission_queue WHERE item_id=?").get(noRoute.hitlItemId).n, 0);
});

test("a routed owner that loses its route before the human decision finalizes without mirror", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  const approval = createOwnerApproval(store, task, { at: 1000 });
  store.approval.answer({
    approvalId: approval.id, agent: "planner", decision: "deny", confidence: 0.2, at: 2000,
  });
  store.webhook.disable({ topic: "dispatch", id: "wh-opencode" });
  const human = store.approval.decide({
    approvalId: approval.id, decision: "approved", decider: "operator", note: "override", at: 3000,
  });
  assert.equal(human.mirrorRequired, false);
  assert.equal(human.reWoken, null);
  assert.equal(human.approval.status, "approved");
  assert.equal(human.approval.stage, "resolved");
  assert.equal(human.approval.decider, "operator");
  assert.equal(human.approval.ownerDecision, "denied");
  assert.equal(store.task.get(approval.hitlItemId).status, "in_progress");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM admission_queue WHERE item_id=?").get(approval.hitlItemId).n, 1);
});

test("ownerless approvals escalate to a human and configured threshold/TTL are applied", (t) => {
  const store = configuredStore(t, { approvalConfidenceThreshold: 0.65, approvalPollTtlMs: 1000 });
  const origin = ORIGIN;
  const unowned = store.epic.create({ title: "Unowned", status: "in_progress" });
  const story = store.story.create({ epicId: unowned.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: "agent-a", assigneeHarness: "test",
  });
  store.task.claim({ id: task.id, agentId: "agent-a", harness: "test", session: "s1" });
  const approval = createOwnerApproval(store, task, { at: 1000 });
  assert.equal(approval.stage, "human");
  assert.equal(approval.escalationReason, "owner_missing");
  assert.equal(approval.ownerAgent, null);
  assert.equal(approval.confidenceThreshold, 0.65);
  assert.equal(approval.expiresAt, null);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM admission_queue WHERE item_id=?").get(approval.hitlItemId).n, 0);
  assert.equal(origin.agent, "agent-a");
});

test("configured owner threshold and TTL decide finality and expiry", (t) => {
  const store = configuredStore(t, { approvalConfidenceThreshold: 0.65, approvalPollTtlMs: 1000 });
  const { task } = seedOwnerTarget(store);
  const approval = createOwnerApproval(store, task, { at: 1000 });
  assert.equal(approval.stage, "owner");
  assert.equal(approval.confidenceThreshold, 0.65);
  assert.equal(approval.expiresAt, 2000);
  const decided = store.approval.answer({
    approvalId: approval.id, agent: "planner", decision: "approve", confidence: 0.65, at: 1500,
  });
  assert.equal(decided.final, true);
  assert.equal(decided.outcome, "approved");

  const secondTask = store.task.create({
    storyId: task.story_id ?? store.item.get(task.id).story_id, title: "T2", status: "ready",
    assigned: "agent-a", assigneeHarness: "test",
  });
  store.task.claim({ id: secondTask.id, agentId: "agent-a", harness: "test", session: "s2" });
  const second = createOwnerApproval(store, secondTask, { at: 3000, comment: "second" });
  const low = store.approval.answer({
    approvalId: second.id, agent: "planner", decision: "approve", confidence: 0.64, at: 3500,
  });
  assert.equal(low.final, false);
  assert.equal(low.escalated, true);
  assert.equal(low.approval.stage, "human");
});

test("approval stats summarize escalation reasons, denial splits and human resolution time", (t) => {
  const store = makeStore(t);
  const { task } = seedOwnerTarget(store);
  const mk = (toolName, args, at) => store.approval.createPending({
    toolName, args, origin: ORIGIN, targetItemId: task.id, serverId: "SRV-1", at,
  });

  const low = mk("backlog_update", { taskId: task.id, comment: "low" }, 1000);
  store.approval.answer({ approvalId: low.id, agent: "planner", decision: "approve", confidence: 0.3, at: 2000 });
  store.approval.decide({ approvalId: low.id, decision: "approved", decider: "operator", at: 5000 });
  store.approval.answer({ approvalId: low.id, agent: "planner", decision: "approve", confidence: 0.9, at: 5500 });

  const explicit = mk("backlog_update", { taskId: task.id, comment: "explicit" }, 6000);
  store.approval.answer({ approvalId: explicit.id, agent: "planner", decision: "escalate", note: "human", at: 7000 });

  const risk = mk("backlog_drop", { id: task.id }, 8000);
  store.approval.answer({ approvalId: risk.id, agent: "planner", decision: "approve", confidence: 0.99, at: 9000 });
  store.approval.decide({ approvalId: risk.id, decision: "denied", decider: "operator", at: 12000 });
  store.approval.answer({ approvalId: risk.id, agent: "planner", decision: "deny", confidence: 0.99, at: 12500 });

  const ownerDeny = mk("backlog_update", { taskId: task.id, comment: "owner-deny" }, 13000);
  store.approval.answer({ approvalId: ownerDeny.id, agent: "planner", decision: "deny", confidence: 0.99, at: 14000 });

  assert.deepEqual(store.approval.stats(), {
    total: 4,
    since: null,
    status: { pending: 1, approved: 1, denied: 2 },
    pendingHuman: 1,
    escalations: {
      reasons: { low_confidence: 1, owner_escalated: 1, risk_gate: 1 },
      explicitOwner: 1,
      lowConfidence: 1,
      riskGate: 1,
    },
    humanDecisions: { approved: 1, denied: 1 },
    denials: { total: 2, owner: 1, afterEscalation: 1 },
    humanResolutionMs: { count: 2, avgMs: 3000, medianMs: 3000 },
  });

  const filtered = store.approval.stats({ since: 6000 });
  assert.equal(filtered.total, 3);
  assert.deepEqual(filtered.status, { pending: 1, approved: 0, denied: 2 });
  assert.deepEqual(filtered.escalations.reasons, { owner_escalated: 1, risk_gate: 1 });
  assert.deepEqual(filtered.humanDecisions, { approved: 0, denied: 1 });
  assert.deepEqual(filtered.humanResolutionMs, { count: 1, avgMs: 3000, medianMs: 3000 });
  assert.throws(() => store.approval.stats({ since: "nope" }), (err) => err.code === "approval_invalid");
});
