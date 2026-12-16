// hitl.test.js — ownership-gated permission/poll queue, heartbeat liveness,
// waiter-lost takeover, and one-shot resolved-decision carry-over.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createStore } from "../../../../src/store/index.js";
import { tempDb } from "./_helpers.js";

function makeStore(t, config = {}) {
  const { dir, dbPath } = tempDb("winch-hitl-");
  const store = createStore({ dbPath, config });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

function seedClaimed(store, { agent = "atlas", harness = "test", session = "sess-atlas", consumerId = "c1" } = {}) {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: agent, assigneeHarness: harness,
  });
  store.task.claim({ id: task.id, agentId: agent, harness, session, consumerId });
  const attempt = store.attempt.list({ itemId: task.id, live: true })[0];
  const sess = store.session.forItem(task.id)[0];
  return { task, attempt, sess, agent, harness, session, consumerId };
}

const identity = (c) => ({
  harness: c.harness, agentId: c.agent, externalSessionId: c.session, consumerId: c.consumerId,
});

function openPermission(store, c, overrides = {}) {
  return store.hitl.open({
    kind: "permission",
    ...identity(c),
    toolUseId: "tu-1",
    toolName: "Bash",
    input: { command: "echo hi" },
    ...overrides,
  });
}

test("ownership is required before any pending row exists", (t) => {
  const store = makeStore(t);
  const res = openPermission(store, { agent: "atlas", harness: "test", session: "unclaimed", consumerId: null });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "not_owned");
  assert.match(res.message, /claim or accept the wake/);
  assert.equal(store.hitl.list().length, 0);
});

test("task ownership gates a permission request and allow returns exact input", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const input = { command: "echo hi", nested: { z: 1, a: [2, 3] } };
  const opened = openPermission(store, c, { input });
  assert.equal(opened.ok, true);
  assert.equal(opened.request.status, "pending");
  assert.equal(opened.request.item_id, c.task.id);
  assert.equal(opened.request.attempt_id, c.attempt.id);
  assert.equal(opened.request.session_id, c.sess.id);

  const allowed = store.hitl.decidePermission({ id: opened.request.id, decision: "allow", note: "ok" });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.request.status, "allowed");
  const taken = store.hitl.takeDecision({ id: opened.request.id });
  assert.equal(taken.state, "decided");
  assert.equal(taken.request.consumed_at != null, true);
  const body = JSON.parse(taken.request.tool_input_json);
  assert.deepEqual(body, input);
  assert.equal(store.hitl.takeDecision({ id: opened.request.id }).state, "consumed");
});

test("planner ownership comes from an accepted admission lease bound to the session", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const adm = store.admission.enqueue({ kind: "story", itemId: epic.id, harness: "test", agentId: "planner" });
  store.admission.markOffered(adm.id, Date.now(), { leaseMs: 60000 });
  const accepted = store.admission.acceptWake({
    id: adm.id, attemptNo: 1, consumerId: "c1", leaseEpoch: 0,
    session: { harness: "test", agentId: "planner", externalSessionId: "planner-sess" },
    at: Date.now(),
  });
  assert.equal(accepted.error, undefined);
  const res = openPermission(store, {
    agent: "planner", harness: "test", session: "planner-sess", consumerId: "c1",
  }, { toolUseId: "tu-plan" });
  assert.equal(res.ok, true);
  assert.equal(res.request.admission_id, adm.id);
  assert.equal(res.request.item_id, epic.id);
  assert.equal(res.request.attempt_id, null);

  const beat = store.hitl.heartbeat({ id: res.request.id });
  assert.equal(beat.ok, true);
  const lease = store.db.prepare("SELECT lease_until FROM admission_attempts WHERE admission_id=? AND ended_at IS NULL").get(adm.id);
  assert.ok(lease.lease_until > Date.now());
});

test("deny carries optional note and interrupt only when asked", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const first = openPermission(store, c, { toolUseId: "tu-a" });
  const denied = store.hitl.decidePermission({ id: first.request.id, decision: "deny", note: "nope" });
  assert.equal(denied.request.status, "denied");
  assert.equal(denied.request.decision_note, "nope");
  assert.equal(denied.request.interrupt, 0);

  const second = openPermission(store, c, { toolUseId: "tu-b", input: { command: "rm" } });
  const hard = store.hitl.decidePermission({ id: second.request.id, decision: "deny", note: "stop", interrupt: true });
  assert.equal(hard.request.interrupt, 1);
});

test("same tool_use_id is idempotent; a different one is a new request", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const first = openPermission(store, c);
  const again = openPermission(store, c);
  assert.equal(again.ok, true);
  assert.equal(again.existing, true);
  assert.equal(again.request.id, first.request.id);
  assert.equal(store.hitl.list().length, 1);
});

test("waiter-lost pending row stays decidable and a later equal request takes it over", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const first = openPermission(store, c);
  const marked = store.hitl.markWaiterLost({
    itemId: c.task.id, attemptId: c.attempt.id, consumerId: c.consumerId,
  });
  assert.equal(marked, 1);
  const lost = store.hitl.get(first.request.id);
  assert.ok(lost.waiter_lost_at != null);
  assert.equal(lost.status, "pending");

  const second = openPermission(store, c, { toolUseId: "tu-2" });
  assert.equal(second.ok, true);
  assert.equal(second.takenOver, true);
  assert.equal(second.request.id, first.request.id, "pending row is reused, not duplicated");
  assert.equal(second.request.tool_use_id, "tu-2");
  assert.equal(second.request.waiter_lost_at, null);
  assert.equal(store.hitl.list().length, 1);
});

test("resolved permission carries over once with reused_from", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const first = openPermission(store, c);
  store.hitl.decidePermission({ id: first.request.id, decision: "allow" });

  const second = openPermission(store, c, { toolUseId: "tu-2" });
  assert.equal(second.immediate, true);
  assert.equal(second.reusedFrom, first.request.id);
  assert.equal(second.request.reused_from, first.request.id);
  assert.equal(second.request.status, "allowed");
  assert.ok(second.request.consumed_at != null);
  assert.ok(store.hitl.get(first.request.id).consumed_at != null, "carried decision is one-shot");

  const third = openPermission(store, c, { toolUseId: "tu-3" });
  assert.equal(third.immediate, undefined);
  assert.equal(third.request.status, "pending");
  assert.equal(third.request.reused_from, null);
});

test("carry-over requires the same item, agent, tool and canonical input", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const first = openPermission(store, c, { input: { a: 1, b: 2 } });
  store.hitl.decidePermission({ id: first.request.id, decision: "deny", note: "no" });

  const different = openPermission(store, c, { toolUseId: "tu-diff", input: { a: 1, b: 3 } });
  assert.equal(different.request.status, "pending");

  const sameCanonical = openPermission(store, c, { toolUseId: "tu-same", input: { b: 2, a: 1 } });
  assert.equal(sameCanonical.immediate, true);
  assert.equal(sameCanonical.reusedFrom, first.request.id);
});

test("poll answers validate question keys and offered option labels", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const input = {
    questions: [
      { question: "Pick a color", header: "Color", options: [{ label: "Red" }, { label: "Blue" }] },
      { question: "Freeform?" },
    ],
  };
  const opened = store.hitl.open({
    kind: "poll", ...identity(c), toolUseId: "tu-poll",
    toolName: "AskUserQuestion", input,
  });
  assert.equal(opened.ok, true);
  const id = opened.request.id;

  assert.throws(() => store.hitl.answerPoll({ id, answers: { "Unknown": "Red" } }), /unknown question/);
  assert.throws(() => store.hitl.answerPoll({ id, answers: { "Pick a color": "Green" } }), /not an offered option/);
  assert.throws(() => store.hitl.answerPoll({ id, answers: { "Freeform?": "" } }), /non-empty/);
  assert.throws(() => store.hitl.answerPoll({ id, answers: [] }), /JSON object/);

  const answered = store.hitl.answerPoll({
    id,
    answers: { "Pick a color": "Red", "Freeform?": "anything" },
    response: "operator note",
  });
  assert.equal(answered.ok, true);
  assert.equal(answered.request.status, "answered");
  const response = JSON.parse(answered.request.response_json);
  assert.deepEqual(response, {
    answers: { "Pick a color": "Red", "Freeform?": "anything" },
    response: "operator note",
  });
});

test("poll answers accept form keys and custom free-form values when custom is enabled", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const input = {
    questions: [{
      key: "q0",
      question: "Which color",
      header: "Color",
      options: [{ label: "Red" }, { label: "Blue" }],
      custom: true,
    }],
  };
  const opened = store.hitl.open({
    kind: "poll", ...identity(c), toolUseId: "tu-custom",
    toolName: "question", input,
  });
  const answered = store.hitl.answerPoll({ id: opened.request.id, answers: { q0: "Green" } });
  assert.equal(answered.ok, true);
  assert.deepEqual(JSON.parse(answered.request.response_json).answers, { q0: "Green" });
});

test("a resolved poll answer carries over once to an equal poll", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const input = { questions: [{ question: "Ship?", options: ["Yes", "No"] }] };
  const first = store.hitl.open({ kind: "poll", ...identity(c), toolUseId: "tu-p1", toolName: "AskUserQuestion", input });
  store.hitl.answerPoll({ id: first.request.id, answers: { "Ship?": "Yes" } });
  const second = store.hitl.open({ kind: "poll", ...identity(c), toolUseId: "tu-p2", toolName: "AskUserQuestion", input });
  assert.equal(second.immediate, true);
  assert.equal(second.reusedFrom, first.request.id);
  assert.equal(second.request.status, "answered");
});

test("deciding a poll through the permission endpoint is rejected", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const poll = store.hitl.open({
    kind: "poll", ...identity(c), toolUseId: "tu-p", toolName: "AskUserQuestion",
    input: { questions: [{ question: "Q", options: ["A"] }] },
  });
  assert.equal(store.hitl.decidePermission({ id: poll.request.id, decision: "allow" }).error, "wrong_kind");
  const perm = openPermission(store, c, { toolUseId: "tu-perm" });
  assert.equal(store.hitl.answerPoll({ id: perm.request.id, answers: {} }).error, "wrong_kind");
});

test("heartbeat sustains attempt, item, delivery and resume liveness", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  // Seed a delivered webhook row and a resume delivery row for this attempt.
  const adm = store.admission.enqueue({ kind: "task", itemId: c.task.id, harness: "test", agentId: "atlas" });
  store.admission.markOffered(adm.id, Date.now() - 1000, { leaseMs: 60000 });
  const delivery = store.delivery.ensure({ admissionId: adm.id, attemptNo: 1, consumerId: c.consumerId });
  store.delivery.markDelivered(delivery.id, { status: 202, at: Date.now() - 5000 });
  store.resume.hand({ itemId: c.task.id, attemptKey: c.attempt.id, attemptNo: 1, consumerId: c.consumerId, at: Date.now() - 5000 });

  const opened = openPermission(store, c);
  const before = Date.now();
  const beat = store.hitl.heartbeat({ id: opened.request.id, at: before + 10 });
  assert.equal(beat.ok, true);
  const attempt = store.db.prepare("SELECT heartbeat_at FROM attempts WHERE id=?").get(c.attempt.id);
  assert.equal(attempt.heartbeat_at, before + 10);
  const d = store.db.prepare("SELECT delivered_at FROM webhook_deliveries WHERE id=?").get(delivery.id);
  assert.equal(d.delivered_at, before + 10);
  const r = store.db.prepare("SELECT handed_at FROM resume_deliveries WHERE item_id=? AND attempt_key=?").get(c.task.id, c.attempt.id);
  assert.equal(r.handed_at, before + 10);
});

test("heartbeat cancels a request when ownership has gone stale", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const opened = openPermission(store, c);
  store.db.prepare("UPDATE attempts SET ended_at=?, status='failed' WHERE id=?").run(Date.now(), c.attempt.id);
  const beat = store.hitl.heartbeat({ id: opened.request.id });
  assert.equal(beat.ok, false);
  assert.equal(beat.reason, "stale_ownership");
  assert.match(beat.message, /stale ownership/);
  assert.equal(store.hitl.get(opened.request.id).status, "cancelled");
});

test("sweepWaiters marks quiet pending requests waiter-lost", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  const opened = openPermission(store, c, { at: 1000 });
  assert.equal(store.hitl.sweepWaiters({ at: 5000, staleMs: 10000 }), 0);
  assert.equal(store.hitl.sweepWaiters({ at: 20000, staleMs: 10000 }), 1);
  assert.equal(store.hitl.get(opened.request.id).waiter_lost_at, 20000);
});

test("hitl list separates permissions and polls by kind", (t) => {
  const store = makeStore(t);
  const c = seedClaimed(store);
  openPermission(store, c, { toolUseId: "tu-perm" });
  store.hitl.open({
    kind: "poll", ...identity(c), toolUseId: "tu-poll", toolName: "AskUserQuestion",
    input: { questions: [{ question: "Q", options: ["A"] }] },
  });
  assert.equal(store.hitl.list({ kind: "permission" }).length, 1);
  assert.equal(store.hitl.list({ kind: "poll" }).length, 1);
  assert.equal(store.hitl.list({ status: "pending" }).length, 2);
});
