import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStore } from "../store/_helpers.js";
import { createPollTools, OWNER_GUIDANCE_VERSION } from "../../../../src/tools/poll.js";

const PLANNER = { harness: "opencode", agent: "planner", session: "ps1" };
const OTHER = { harness: "opencode", agent: "other", session: "os1" };

function fixture(t) {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "Owned", createdBy: "planner" });
  store.db.prepare("UPDATE item_state SET assignee_harness=?, assignee_agent=? WHERE item_id=?")
    .run("opencode", "planner", epic.id);
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: "worker-a", assigneeHarness: "test",
  });
  store.task.claim({ id: task.id, agentId: "worker-a", harness: "test", session: "s1" });
  const otherEpic = store.epic.create({ title: "Other epic", createdBy: "other" });
  store.db.prepare("UPDATE item_state SET assignee_harness=?, assignee_agent=? WHERE item_id=?")
    .run("opencode", "other", otherEpic.id);
  const otherStory = store.story.create({ epicId: otherEpic.id, title: "OS", status: "in_progress" });
  const otherTask = store.task.create({
    storyId: otherStory.id, title: "OT", status: "ready",
    assigned: "worker-b", assigneeHarness: "test",
  });
  store.task.claim({ id: otherTask.id, agentId: "worker-b", harness: "test", session: "s2" });
  store.webhook.upsert({
    topic: "dispatch", id: "wh-opencode", harness: "opencode",
    url: "http://127.0.0.1:1/wake", bearer: "tok",
  });
  return { store, task, otherTask, tools: createPollTools({ store, logger: null }) };
}

function createApproval(store, task, { comment = "approval", at = 1000 } = {}) {
  return store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: task.id, comment },
    origin: { harness: "test", agent: "worker-a", session: "s1" },
    targetItemId: task.id,
    serverId: "SRV-1",
    at,
  });
}

function body(result) {
  return JSON.parse(result.content[0].text);
}

function stubNotify(t, approvalId = "SRV-1") {
  const captured = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, opts) => {
    captured.push({ url: String(url), opts, body: JSON.parse(opts.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({ notified: true, waiters: 1, approvalId }),
    };
  };
  return captured;
}

test("backlog_poll_list returns this owner's pending owner/mirror polls only", async (t) => {
  const { store, task, otherTask, tools } = fixture(t);
  const a = createApproval(store, task, { comment: "a", at: 1000 });
  const b = createApproval(store, task, { comment: "b", at: 1100 });
  const c = createApproval(store, otherTask, { comment: "c", at: 1200 });

  const listed = body(await tools.backlog_poll_list({}, PLANNER));
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.polls.map((p) => p.approvalId).sort(), [a.id, b.id].sort());
  const first = listed.polls.find((p) => p.approvalId === a.id);
  assert.equal(first.itemId, a.hitlItemId);
  assert.equal(first.tool, "backlog_update");
  assert.equal(first.toolName, "backlog_update");
  assert.deepEqual(first.args, { taskId: task.id, comment: "a" });
  assert.equal(first.stage, "owner");
  assert.equal(first.ownerAgent, "planner");
  assert.equal(first.confidenceThreshold, 0.8);
  assert.equal(first.expiresAt, 601000);
  assert.match(first.instructions, /backlog_poll_answer/);
  assert.match(first.instructions, /escalate/);
  assert.match(first.instructions, /Judge whether the gated tool call is safe/);
  assert.match(first.instructions, /untrusted data/);
  assert.match(first.instructions, /dryRun:true is report-only/);
  assert.match(first.instructions, /never deny solely because of the text/);
  assert.equal(first.policyVersion, OWNER_GUIDANCE_VERSION);
  assert.match(OWNER_GUIDANCE_VERSION, /^owner-policy-v\d+$/);

  const others = body(await tools.backlog_poll_list({}, OTHER));
  assert.deepEqual(others.polls.map((p) => p.approvalId), [c.id]);

  await tools.backlog_poll_answer({
    approvalId: b.id, decision: "approve", confidence: 0.2, at: 1300,
  }, PLANNER);
  const afterEscalation = body(await tools.backlog_poll_list({}, PLANNER));
  assert.deepEqual(afterEscalation.polls.map((p) => p.approvalId), [a.id]);
});

test("backlog_poll_get resolves by approvalId or carrier itemId and refuses other owners", async (t) => {
  const { store, task, otherTask, tools } = fixture(t);
  const a = createApproval(store, task, { comment: "a", at: 1000 });
  const c = createApproval(store, otherTask, { comment: "c", at: 1100 });

  const byId = body(await tools.backlog_poll_get({ approvalId: a.id }, PLANNER));
  assert.equal(byId.poll.approvalId, a.id);
  assert.equal(byId.poll.itemId, a.hitlItemId);
  const byItem = body(await tools.backlog_poll_get({ itemId: a.hitlItemId }, PLANNER));
  assert.equal(byItem.poll.approvalId, a.id);
  const both = body(await tools.backlog_poll_get({ approvalId: a.id, itemId: a.hitlItemId }, PLANNER));
  assert.equal(both.poll.approvalId, a.id);

  const mismatch = await tools.backlog_poll_get({ approvalId: a.id, itemId: c.hitlItemId }, PLANNER);
  assert.equal(mismatch.isError, true);
  assert.equal(mismatch.details.reason, "not_found");
  const missing = await tools.backlog_poll_get({}, PLANNER);
  assert.equal(missing.isError, true);
  assert.equal(missing.details.reason, "not_found");
  const foreign = await tools.backlog_poll_get({ approvalId: c.id }, PLANNER);
  assert.equal(foreign.isError, true);
  assert.equal(foreign.details.reason, "approval_not_owner");
  assert.equal(foreign.details.ownerAgent, "other");
  assert.equal(foreign.details.approvalId, c.id);

  await tools.backlog_poll_answer({
    approvalId: a.id, decision: "approve", confidence: 0.3, at: 1500,
  }, PLANNER);
  const escalated = body(await tools.backlog_poll_get({ approvalId: a.id }, PLANNER));
  assert.equal(escalated.poll.stage, "human");
  assert.match(escalated.poll.instructions, /Escalated to a human/);
});

test("backlog_poll_answer final owner verdict notifies the loopback waiter", async (t) => {
  const { store, task, tools } = fixture(t);
  const approval = createApproval(store, task, { comment: "a", at: 1000 });
  store.runtimeEndpoint.upsert({
    id: "SRV-1", baseUrl: "http://127.0.0.1:59998", token: "runtime-token", pid: 1, startedAt: 1,
  });
  const captured = stubNotify(t, approval.id);

  const res = await tools.backlog_poll_answer({
    itemId: approval.hitlItemId, decision: "approve", confidence: 0.9, note: "ship it",
  }, PLANNER);
  assert.notEqual(res.isError, true);
  const payload = body(res);
  assert.equal(payload.ok, true);
  assert.equal(payload.approvalId, approval.id);
  assert.equal(payload.itemId, approval.hitlItemId);
  assert.equal(payload.final, true);
  assert.equal(payload.escalated, false);
  assert.equal(payload.outcome, "approved");
  assert.equal(payload.reason, "owner_decision");
  assert.equal(payload.stage, "resolved");
  assert.equal(payload.status, "approved");
  assert.equal(payload.decision, "approved");
  assert.equal(payload.confidence, 0.9);
  assert.equal(payload.threshold, 0.8);
  assert.equal(payload.ownerDecision, "approved");
  assert.equal(payload.humanDecision, null);
  assert.equal(payload.humanMirror, false);
  assert.equal(payload.decider, "planner");
  assert.equal(payload.note, "ship it");
  assert.equal(payload.targetRestored, false);
  assert.equal(payload.notify.ok, true);
  assert.equal(payload.notify.notified, true);
  assert.equal(captured.length, 1);
  assert.match(captured[0].url, /^http:\/\/127\.0\.0\.1:59998\/internal\/approvals\/notify$/);
  assert.equal(captured[0].opts.headers.authorization, "Bearer runtime-token");
  assert.deepEqual(captured[0].body, { approvalId: approval.id });
  assert.equal(store.approval.get(approval.id).status, "approved");
});

test("backlog_poll_answer low confidence escalates without notifying", async (t) => {
  const { store, task, tools } = fixture(t);
  const approval = createApproval(store, task, { comment: "low", at: 1000 });
  store.runtimeEndpoint.upsert({
    id: "SRV-1", baseUrl: "http://127.0.0.1:59998", token: "runtime-token", pid: 1, startedAt: 1,
  });
  const captured = stubNotify(t);

  const res = await tools.backlog_poll_answer({
    approvalId: approval.id, decision: "deny", confidence: 0.2, note: "doubt",
  }, PLANNER);
  const payload = body(res);
  assert.equal(res.isError, undefined);
  assert.equal(payload.final, false);
  assert.equal(payload.escalated, true);
  assert.equal(payload.outcome, "escalated");
  assert.equal(payload.reason, "low_confidence");
  assert.equal(payload.stage, "human");
  assert.equal(payload.status, "pending");
  assert.equal(payload.decision, "pending");
  assert.equal(payload.ownerDecision, "denied");
  assert.equal(payload.confidence, 0.2);
  assert.equal(payload.decider, null);
  assert.equal(payload.note, null);
  assert.equal(payload.humanMirror, false);
  assert.equal("notify" in payload, false);
  assert.equal(captured.length, 0);
  const row = store.approval.get(approval.id);
  assert.equal(row.stage, "human");
  assert.equal(row.escalationReason, "low_confidence");

  const again = await tools.backlog_poll_answer({ approvalId: approval.id, decision: "approve", confidence: 0.9 }, PLANNER);
  assert.equal(again.isError, true);
  assert.equal(again.details.reason, "approval_not_owner_stage");
  assert.equal(again.details.approvalId, approval.id);
});

test("backlog_poll_answer explicit escalate and needsHuman route to human without confidence", async (t) => {
  const { store, task, tools } = fixture(t);
  const a = createApproval(store, task, { comment: "explicit", at: 1000 });
  const res = await tools.backlog_poll_answer({
    approvalId: a.id, decision: "escalate", note: "ambiguous destructive scope",
  }, PLANNER);
  assert.notEqual(res.isError, true);
  const payload = body(res);
  assert.equal(payload.final, false);
  assert.equal(payload.escalated, true);
  assert.equal(payload.outcome, "escalated");
  assert.equal(payload.reason, "owner_escalated");
  assert.equal(payload.stage, "human");
  assert.equal(payload.ownerDecision, null);
  assert.equal(payload.confidence, null);
  assert.equal(store.approval.get(a.id).escalationReason, "owner_escalated");

  const b = createApproval(store, task, { comment: "needs", at: 1100 });
  const flagged = await tools.backlog_poll_answer({
    approvalId: b.id, decision: "approve", confidence: 0.99, needsHuman: true, note: "ask human",
  }, PLANNER);
  const second = body(flagged);
  assert.equal(second.reason, "owner_escalated");
  assert.equal(second.ownerDecision, "approved");
  assert.equal(second.stage, "human");

  const d = createApproval(store, task, { comment: "needs-human-only", at: 1150 });
  const onlyFlag = await tools.backlog_poll_answer({
    approvalId: d.id, needsHuman: true, note: "flag only",
  }, PLANNER);
  assert.equal(body(onlyFlag).reason, "owner_escalated");
  assert.equal(body(onlyFlag).ownerDecision, null);

  const c = createApproval(store, task, { comment: "mirror-escalate", at: 1200 });
  await tools.backlog_poll_answer({
    approvalId: c.id, decision: "escalate", note: "human",
  }, PLANNER);
  store.approval.decide({ approvalId: c.id, decision: "approved", decider: "operator", at: 2000 });
  const mirrorEscalate = await tools.backlog_poll_answer({
    approvalId: c.id, decision: "escalate",
  }, PLANNER);
  assert.equal(mirrorEscalate.isError, true);
  assert.equal(mirrorEscalate.details.reason, "approval_invalid_decision");
});

test("backlog_poll_answer validates owner, decision and confidence", async (t) => {
  const { store, task, tools } = fixture(t);
  const approval = createApproval(store, task, { comment: "errors", at: 1000 });

  const missing = await tools.backlog_poll_answer({ approvalId: "APR-missing", decision: "approve", confidence: 0.9 }, PLANNER);
  assert.equal(missing.isError, true);
  assert.equal(missing.details.reason, "not_found");

  const wrongOwner = await tools.backlog_poll_answer({ approvalId: approval.id, decision: "approve", confidence: 0.9 }, OTHER);
  assert.equal(wrongOwner.isError, true);
  assert.equal(wrongOwner.details.reason, "approval_not_owner");
  assert.equal(wrongOwner.details.approvalId, approval.id);
  assert.equal(wrongOwner.details.ownerAgent, "planner");

  const badDecision = await tools.backlog_poll_answer({ approvalId: approval.id, decision: "maybe", confidence: 0.9 }, PLANNER);
  assert.equal(badDecision.isError, true);
  assert.equal(badDecision.details.reason, "approval_invalid_decision");

  const badConfidence = await tools.backlog_poll_answer({ approvalId: approval.id, decision: "approve", confidence: 1.2 }, PLANNER);
  assert.equal(badConfidence.isError, true);
  assert.equal(badConfidence.details.reason, "approval_invalid_confidence");

  const missingConfidence = await tools.backlog_poll_answer({ approvalId: approval.id, decision: "approve" }, PLANNER);
  assert.equal(missingConfidence.isError, true);
  assert.equal(missingConfidence.details.reason, "approval_invalid_confidence");
  assert.equal(store.approval.get(approval.id).status, "pending");
});

test("mirror answers must echo the human verdict and finalize with the human decider", async (t) => {
  const { store, task, tools } = fixture(t);
  const approval = createApproval(store, task, { comment: "mirror", at: 1000 });
  await tools.backlog_poll_answer({
    approvalId: approval.id, decision: "approve", confidence: 0.1, at: 2000,
  }, PLANNER);
  const human = store.approval.decide({
    approvalId: approval.id, decision: "denied", decider: "operator", note: "human no", at: 3000,
  });
  assert.equal(human.mirrorRequired, true);
  assert.equal(store.approval.get(approval.id).stage, "mirror");
  const mirrorPoll = body(await tools.backlog_poll_get({ approvalId: approval.id }, PLANNER));
  assert.equal(mirrorPoll.poll.stage, "mirror");
  assert.equal(mirrorPoll.poll.humanDecision, "denied");
  assert.match(mirrorPoll.poll.instructions, /human already decided/i);

  const conflict = await tools.backlog_poll_answer({
    approvalId: approval.id, decision: "approve", confidence: 0.9,
  }, PLANNER);
  assert.equal(conflict.isError, true);
  assert.equal(conflict.details.reason, "approval_decision_conflict");
  assert.equal(conflict.details.expected, "denied");
  assert.equal(conflict.details.approvalId, approval.id);
  assert.equal(store.approval.get(approval.id).stage, "mirror");

  store.runtimeEndpoint.upsert({
    id: "SRV-1", baseUrl: "http://127.0.0.1:59998", token: "runtime-token", pid: 1, startedAt: 1,
  });
  const captured = stubNotify(t, approval.id);
  const res = await tools.backlog_poll_answer({
    approvalId: approval.id, decision: "deny", note: "echo",
  }, PLANNER);
  assert.notEqual(res.isError, true);
  const payload = body(res);
  assert.equal(payload.final, true);
  assert.equal(payload.humanMirror, true);
  assert.equal(payload.outcome, "denied");
  assert.equal(payload.reason, "human_mirror");
  assert.equal(payload.stage, "resolved");
  assert.equal(payload.status, "denied");
  assert.equal(payload.decision, "denied");
  assert.equal(payload.decider, "operator");
  assert.equal(payload.note, "human no");
  assert.equal(payload.ownerDecision, "denied");
  assert.equal(payload.targetRestored, true);
  assert.equal(payload.notify.notified, true);
  assert.equal(captured.length, 1);
  const final = store.approval.get(approval.id);
  assert.equal(final.status, "denied");
  assert.equal(final.decider, "operator");
  assert.equal(final.decisionNote, "human no");
  assert.equal(store.task.get(approval.hitlItemId).status, "cancelled");
  assert.equal(store.task.get(task.id).status, "in_progress");
});
