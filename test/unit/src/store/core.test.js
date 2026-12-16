import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import { createStore } from "../../../../src/store/index.js";
import { recover } from "../../../../src/dispatch/core.js";
import {
  createCore,
  now,
  jsonOut,
  jsonIn,
  splitSessionKey,
  MAX_ATTEMPTS,
  STATUSES_BY_KIND,
  DEFAULT_STATUS,
  ITEM_TERMINAL,
  EPIC_STATUSES,
  STORY_STATUSES,
  TASK_STATUSES,
  EXECUTION_KINDS,
  ITEM_KINDS,
} from "../../../../src/store/core.js";
import { makeStore, tempDb } from "./_helpers.js";

function coreFor(store) {
  return createCore({ db: store.db, cfg: store.config });
}

function seed(store) {
  const epic = store.item.create({ kind: "epic", title: "E", emit: false, createdAt: 1000 });
  const story = store.item.create({ kind: "story", parentId: epic.id, title: "S", emit: false, createdAt: 2000 });
  const task = store.item.create({ kind: "task", parentId: story.id, title: "T", emit: false, createdAt: 3000 });
  return { epic, story, task };
}

test("core exports the status vocabulary and time helper", () => {
  assert.equal(MAX_ATTEMPTS, 3);
  assert.equal(STATUSES_BY_KIND.epic, EPIC_STATUSES);
  assert.equal(STATUSES_BY_KIND.story, STORY_STATUSES);
  assert.equal(STATUSES_BY_KIND.task, TASK_STATUSES);
  assert.deepEqual(DEFAULT_STATUS, { epic: "backlog", story: "backlog", task: "backlog" });
  assert.deepEqual([...ITEM_TERMINAL], ["done", "cancelled"]);
  assert.ok(EPIC_STATUSES.includes("blocked"));
  assert.ok(EXECUTION_KINDS.includes("manual"));
  assert.deepEqual(ITEM_KINDS, ["epic", "story", "task"]);
  const before = Date.now();
  const value = now();
  const after = Date.now();
  assert.ok(Number.isInteger(value));
  assert.ok(value >= before && value <= after);
});

test("jsonOut and jsonIn round-trip values and swallow malformed JSON", () => {
  assert.equal(jsonOut(null), null);
  assert.equal(jsonOut(undefined), null);
  assert.equal(jsonOut({ a: 1 }), '{"a":1}');
  assert.equal(jsonOut([1, 2]), "[1,2]");
  assert.equal(jsonIn(null), null);
  assert.equal(jsonIn(undefined), null);
  assert.deepEqual(jsonIn('{"a":1}'), { a: 1 });
  assert.equal(jsonIn("{broken"), null);
  assert.equal(jsonIn("42"), 42);
});

test("splitSessionKey requires three segments and keeps colons in the session id", () => {
  assert.equal(splitSessionKey(null), null);
  assert.equal(splitSessionKey(42), null);
  assert.equal(splitSessionKey("a:b"), null);
  assert.deepEqual(splitSessionKey("harness:agent:sess"), {
    harness: "harness", agent: "agent", session: "sess",
  });
  assert.deepEqual(splitSessionKey("harness:agent:sess:with:colons"), {
    harness: "harness", agent: "agent", session: "sess:with:colons",
  });
});

test("ancestors walks from an item up to its epic", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { epic, story, task } = seed(store);
  const sub = store.item.create({ kind: "task", parentId: task.id, title: "sub", emit: false });

  assert.deepEqual(core.ancestors(sub.id), [
    { id: sub.id, kind: "task" },
    { id: task.id, kind: "task" },
    { id: story.id, kind: "story" },
    { id: epic.id, kind: "epic" },
  ]);
  assert.deepEqual(core.ancestors(story.id), [
    { id: story.id, kind: "story" },
    { id: epic.id, kind: "epic" },
  ]);
  assert.deepEqual(core.ancestors(epic.id), [{ id: epic.id, kind: "epic" }]);
  assert.deepEqual(core.ancestors("ITM-missing"), []);
});

test("decorate projects parsed state, sorted tags, hierarchy ids, and empty attempts", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const epic = store.item.create({
    kind: "epic", title: "E", priority: 80, ownerTeam: "core", createdBy: "atlas",
    state: { wait: { kind: "deps" } }, emit: false, tags: ["zeta", "alpha"],
  });
  const story = store.item.create({
    kind: "story", parentId: epic.id, title: "S", emit: false, tags: ["mid", "alto"],
  });
  const task = store.item.create({
    kind: "task", parentId: story.id, title: "T", emit: false, tags: ["build"],
  });

  const epicRow = core.getRow(epic.id);
  assert.equal(epicRow.kind, "epic");
  assert.equal(epicRow.owner_team, "core");
  assert.equal(epicRow.created_by, "atlas");
  assert.deepEqual(epicRow.tags, ["alpha", "zeta"]);
  assert.deepEqual(epicRow.state_json, { wait: { kind: "deps" } });
  assert.equal(epicRow.story_id, null);
  assert.equal(epicRow.epic_id, epic.id);

  const storyRow = core.getRow(story.id);
  assert.deepEqual(storyRow.tags, ["alto", "mid"]);
  assert.equal(storyRow.story_id, null);
  assert.equal(storyRow.epic_id, epic.id);

  const row = core.getRow(task.id);
  assert.equal(row.parent_id, story.id);
  assert.deepEqual(row.tags, ["build"]);
  assert.deepEqual(row.state_json, {});
  assert.deepEqual(row.execution_args, {});
  assert.ok(row.capabilities.includes("workspace"));
  assert.deepEqual(row.capabilities_declared, []);
  assert.deepEqual(row.capabilities_missing, []);
  assert.equal(row.assigned, null);
  assert.equal(row.attempt_count, 0);
  assert.equal(row.claimed_at, null);
  assert.equal(row.claim_expires_at, null);
  assert.equal(row.lease_seconds, null);
  assert.equal(row.last_heartbeat, null);
  assert.equal(row.gate_type, null);
  assert.equal(row.blocked_at, null);
  assert.equal(row.result_summary, null);
  assert.equal(row.attempt_id, null);
  assert.equal(row.session_id, null);
  assert.equal(row.flow_id, null);
  assert.equal(row.task_run_id, null);
  assert.equal(row.story_id, story.id);
  assert.equal(row.epic_id, epic.id);

  store.db.prepare("UPDATE items SET execution_args='not-json' WHERE id=?").run(story.id);
  const malformed = core.getRow(story.id);
  assert.deepEqual(malformed.execution_args, {});
});

test("decorate reports declared capabilities and why they are unmet", (t) => {
  const store = makeStore(t);
  store.capability.set("workspace", { enabled: false });
  const core = coreFor(store);
  const { story } = seed(store);
  const task = store.item.create({
    kind: "task", parentId: story.id, title: "T", emit: false, capabilities: ["workspace"],
  });

  const row = core.getRow(task.id);
  assert.equal(row.status, "backlog");
  assert.deepEqual(row.capabilities, []);
  assert.deepEqual(row.capabilities_declared, ["workspace"]);
  assert.deepEqual(row.capabilities_missing, [{ name: "workspace", reason: "off" }]);
});

test("decorate projects live and latest attempt lease, session, and result fields", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { task } = seed(store);
  const sess1 = core.ensureSession({ harness: "test", agentId: "a", externalSessionId: "s1", itemId: task.id });
  const first = core.createAttempt({
    itemId: task.id, sessionId: sess1.id, status: "running", claimedAt: 1000,
    leaseSeconds: 30, result: { summary: "first" },
  });

  let row = core.getRow(task.id);
  assert.equal(row.attempt_count, 1);
  assert.equal(row.attempt_id, first.id);
  assert.equal(row.session_id, sess1.id);
  assert.equal(row.claimed_at, 1000);
  assert.equal(row.claim_expires_at, 1000 + 30 * 1000);
  assert.equal(row.lease_seconds, 30);
  assert.equal(row.last_heartbeat, 1000);
  assert.equal(row.result_summary, "first");

  core.endAttempt(first.id, { status: "released", endedAt: 1500 });
  row = core.getRow(task.id);
  assert.equal(row.attempt_count, 1);
  assert.equal(row.attempt_id, first.id);
  assert.equal(row.session_id, sess1.id);
  assert.equal(row.claimed_at, null);
  assert.equal(row.claim_expires_at, null);
  assert.equal(row.lease_seconds, 30);
  assert.equal(row.last_heartbeat, 1000);
  assert.equal(row.result_summary, "first");

  const sess2 = core.ensureSession({ harness: "test", agentId: "a", externalSessionId: "s2", itemId: task.id });
  const second = core.createAttempt({
    itemId: task.id, sessionId: sess2.id, status: "gated", claimedAt: 2000,
    leaseSeconds: 90, result: { summary: "second" },
  });
  row = core.getRow(task.id);
  assert.equal(row.attempt_count, 2);
  assert.equal(row.attempt_id, second.id);
  assert.equal(row.session_id, sess2.id);
  assert.equal(row.claimed_at, 2000);
  assert.equal(row.claim_expires_at, 2000 + 90 * 1000);
  assert.equal(row.lease_seconds, 90);
  assert.equal(row.last_heartbeat, null);
  assert.equal(row.result_summary, "second");
});

test("decorate projects gate metadata only for a blocked item with a gated attempt", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { story, task } = seed(store);
  const session = core.ensureSession({ harness: "test", agentId: "a", externalSessionId: "s1", itemId: task.id });
  const gated = core.createAttempt({
    itemId: task.id, sessionId: session.id, status: "gated", claimedAt: 2000,
    leaseSeconds: 90, gateRecord: { type: "architecture" },
  });
  core.endAttempt(gated.id, { status: "gated", endedAt: 2500 });
  store.db.prepare("UPDATE item_state SET status='blocked' WHERE item_id=?").run(task.id);

  const blockedRow = core.getRow(task.id);
  assert.equal(blockedRow.status, "blocked");
  assert.equal(blockedRow.gate_type, "architecture");
  assert.equal(blockedRow.blocked_at, 2500);
  assert.equal(blockedRow.claimed_at, null);
  assert.equal(blockedRow.claim_expires_at, null);
  assert.equal(blockedRow.lease_seconds, 90);
  assert.equal(blockedRow.last_heartbeat, null);
  assert.equal(blockedRow.attempt_id, gated.id);
  assert.equal(blockedRow.session_id, session.id);

  const plain = store.item.create({
    kind: "task", parentId: story.id, title: "T2", status: "blocked", emit: false,
  });
  const otherSession = core.ensureSession({ harness: "test", agentId: "a", externalSessionId: "s2", itemId: plain.id });
  const released = core.createAttempt({
    itemId: plain.id, sessionId: otherSession.id, status: "released", claimedAt: 100,
    leaseSeconds: 10, endedAt: 200, result: { summary: "x" },
  });
  const plainRow = core.getRow(plain.id);
  assert.equal(plainRow.gate_type, null);
  assert.equal(plainRow.blocked_at, null);
  assert.equal(plainRow.attempt_id, released.id);
  assert.equal(plainRow.result_summary, "x");

  store.db.prepare("UPDATE item_state SET status='backlog' WHERE item_id=?").run(task.id);
  const notBlocked = core.getRow(task.id);
  assert.equal(notBlocked.gate_type, null);
  assert.equal(notBlocked.blocked_at, null);
});

test("getRow and listRows hide soft-deleted items unless includeDeleted is set", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { epic, story, task } = seed(store);
  store.db.prepare("UPDATE item_state SET deleted_at=? WHERE item_id=?").run(5000, task.id);

  assert.equal(core.getRow(task.id), null);
  assert.equal(core.getRow(task.id, { includeDeleted: true }).id, task.id);
  assert.equal(core.decorate(null), null);
  const raw = store.db.prepare(core.ITEM_SELECT + " WHERE i.id=?").get(task.id);
  assert.equal(core.decorate(raw), null);
  assert.equal(core.decorate(raw, { includeDeleted: true }).id, task.id);

  assert.deepEqual(core.listRows({ kind: "epic" }).map((r) => r.id), [epic.id]);
  assert.deepEqual(core.listRows({ kind: "task" }), []);
  assert.deepEqual(core.listRows({ kind: "task", includeDeleted: true }).map((r) => r.id), [task.id]);
  assert.deepEqual(core.listRows().map((r) => r.id), [epic.id, story.id]);

  store.db.prepare("UPDATE item_state SET deleted_at=NULL WHERE item_id=?").run(task.id);
  assert.deepEqual(core.listRows().map((r) => r.id), [epic.id, story.id, task.id]);
});

test("listRows filters and orders epics and non-tasks by priority, tasks by creation", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const e1 = store.item.create({ kind: "epic", title: "e1", priority: 10, createdAt: 3000, emit: false });
  const e2 = store.item.create({ kind: "epic", title: "e2", priority: 90, createdAt: 2000, emit: false });
  const e3 = store.item.create({ kind: "epic", title: "e3", priority: 90, createdAt: 1000, emit: false });
  const s1 = store.item.create({
    kind: "story", parentId: e1.id, title: "s1", status: "in_progress", priority: 20, createdAt: 1000, emit: false,
  });
  const s2 = store.item.create({
    kind: "story", parentId: e2.id, title: "s2", status: "in_progress", priority: 80, createdAt: 2000, emit: false,
  });
  const t1 = store.item.create({
    kind: "task", parentId: s1.id, title: "t1", priority: 99, createdAt: 5000, status: "backlog", emit: false,
  });
  const t2 = store.item.create({
    kind: "task", parentId: s1.id, title: "t2", priority: 1, createdAt: 1000, status: "backlog",
    assigneeAgent: "agent-a", assigneeHarness: "harness-a", emit: false,
  });

  assert.deepEqual(core.listRows({ kind: "epic" }).map((r) => r.id), [e3.id, e2.id, e1.id]);
  assert.deepEqual(core.listRows({ kind: "story" }).map((r) => r.id), [s2.id, s1.id]);
  assert.deepEqual(core.listRows({ kind: "task" }).map((r) => r.id), [t2.id, t1.id]);
  assert.deepEqual(core.listRows({ kind: "task", status: "backlog" }).map((r) => r.id), [t1.id]);
  assert.deepEqual(core.listRows({ kind: "task", assigned: "agent-a", assignedHarness: "harness-a" }).map((r) => r.id), [t2.id]);
  assert.deepEqual(core.listRows({ kind: "task", parentId: s1.id }).map((r) => r.id), [t2.id, t1.id]);
  assert.deepEqual(core.listRows({ kind: "story", parentId: e2.id }).map((r) => r.id), [s2.id]);
  assert.deepEqual(core.listRows({ kind: "story", parentId: e2.id, status: "done" }), []);
  assert.equal(core.listRows().length, 7);
});

test("appendEvent stores payload JSON, fires the hook, and reads back by id", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { epic } = seed(store);
  const seen = [];
  core.setEventHook((id) => seen.push(id));

  const id1 = core.appendEvent({
    itemId: epic.id, fromStatus: null, toStatus: "backlog", kind: "epic.created",
    actor: "atlas", note: "created", payload: { why: "test" }, at: 1234,
  });
  assert.equal(typeof id1, "number");
  assert.deepEqual(seen, [id1]);
  const row = core.eventById(id1);
  assert.equal(row.item_id, epic.id);
  assert.equal(row.from_status, null);
  assert.equal(row.to_status, "backlog");
  assert.equal(row.kind, "epic.created");
  assert.equal(row.actor, "atlas");
  assert.equal(row.note, "created");
  assert.deepEqual(JSON.parse(row.payload_json), { why: "test" });
  assert.equal(row.created_at, 1234);
  assert.equal(row.attempt_id, null);
  assert.equal(row.session_id, null);

  const id2 = core.appendEvent({ itemId: epic.id, toStatus: "ready", at: 1235 });
  assert.deepEqual(seen, [id1, id2]);
  const blank = core.eventById(id2);
  assert.equal(blank.kind, null);
  assert.equal(blank.actor, null);
  assert.equal(blank.note, null);
  assert.equal(blank.payload_json, null);

  core.setEventHook(null);
  const before = Date.now();
  const id3 = core.appendEvent({ itemId: epic.id, toStatus: "backlog" });
  const after = Date.now();
  assert.deepEqual(seen, [id1, id2]);
  const defaulted = core.eventById(id3);
  assert.ok(defaulted.created_at >= before && defaulted.created_at <= after);
  assert.equal(core.eventById(999999), null);
});

test("eventsFor returns all events oldest-first and a limited tail newest-first", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { epic, story } = seed(store);
  const first = core.appendEvent({ itemId: epic.id, toStatus: "backlog", at: 1 });
  const other = core.appendEvent({ itemId: story.id, toStatus: "backlog", at: 2 });
  const second = core.appendEvent({ itemId: epic.id, toStatus: "in_progress", at: 3 });
  const third = core.appendEvent({ itemId: epic.id, toStatus: "done", at: 4 });

  assert.deepEqual(core.eventsFor(epic.id).map((e) => e.id), [first, second, third]);
  assert.deepEqual(core.eventsFor(epic.id, 2).map((e) => e.id), [third, second]);
  assert.deepEqual(core.eventsFor(epic.id, 10).map((e) => e.id), [third, second, first]);
  assert.deepEqual(core.eventsFor(epic.id, 0).map((e) => e.id), [first, second, third]);
  assert.equal(core.eventsFor(epic.id).some((e) => e.id === other), false);
  assert.deepEqual(core.eventsFor("ITM-missing"), []);
});

test("kindForTransition names creation, gates, terminal states, claims, and releases", (t) => {
  const store = makeStore(t);
  const { kindForTransition } = coreFor(store);
  assert.equal(kindForTransition("task", null, "backlog"), "task.created");
  assert.equal(kindForTransition("task", "ready", "blocked", "architecture"), "gate.opened");
  assert.equal(kindForTransition("task", "ready", "blocked"), "task.blocked");
  assert.equal(kindForTransition("task", "ready", "blocked", ""), "task.blocked");
  assert.equal(kindForTransition("task", "blocked", "ready", "architecture"), "gate.dissolved");
  assert.equal(kindForTransition("story", "blocked", "ready"), "story.released");
  assert.equal(kindForTransition("task", "blocked", "done", "architecture"), "task.completed");
  assert.equal(kindForTransition("epic", "in_progress", "cancelled"), "epic.cancelled");
  assert.equal(kindForTransition("task", "ready", "in_progress"), "task.claimed");
  assert.equal(kindForTransition("story", "ready", "in_progress"), "story.updated");
  assert.equal(kindForTransition("task", "in_progress", "ready"), "task.released");
  assert.equal(kindForTransition("epic", "backlog", "review"), "epic.updated");
  assert.equal(kindForTransition("epic", "backlog", "ready"), "epic.released");
});

test("ensureSession reuses identity, retargets the item, and promotes a fanout", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { epic, story, task } = seed(store);

  const created = core.ensureSession({ harness: "h", agentId: "a", externalSessionId: "ext", itemId: task.id });
  assert.match(created.id, /^SES-/);
  assert.equal(created.item_id, task.id);
  assert.equal(created.harness, "h");
  assert.equal(created.agent_id, "a");
  assert.equal(created.external_session_id, "ext");
  assert.equal(created.kind, "claim");
  assert.equal(created.parent_session_id, null);
  assert.equal(created.session_key, "h:a:ext");
  assert.ok(created.created_at > 0);

  const reused = core.ensureSession({
    harness: "h", agentId: "a", externalSessionId: "ext", itemId: story.id, kind: "system",
  });
  assert.equal(reused.id, created.id);
  assert.equal(reused.item_id, story.id);
  assert.equal(reused.kind, "claim");
  assert.equal(reused.parent_session_id, null);

  const parent = core.ensureSession({ harness: "h", agentId: "parent", externalSessionId: "p", itemId: epic.id });
  const fanout = core.ensureSession({
    harness: "h", agentId: "a", externalSessionId: "ext", itemId: task.id, parentSessionId: parent.id,
  });
  assert.equal(fanout.id, created.id);
  assert.equal(fanout.item_id, task.id);
  assert.equal(fanout.parent_session_id, parent.id);
  assert.equal(fanout.kind, "fanout");

  const otherParent = core.ensureSession({ harness: "h", agentId: "parent2", externalSessionId: "p2", itemId: epic.id });
  const kept = core.ensureSession({
    harness: "h", agentId: "a", externalSessionId: "ext", itemId: task.id, parentSessionId: otherParent.id,
  });
  assert.equal(kept.parent_session_id, parent.id);
  assert.equal(kept.kind, "fanout");

  const separate = core.ensureSession({ harness: "h2", agentId: "a", externalSessionId: "ext", itemId: task.id });
  assert.notEqual(separate.id, created.id);
  const bornFanout = core.ensureSession({
    harness: "h", agentId: "b", externalSessionId: "ext2", itemId: task.id,
    kind: "claim", parentSessionId: parent.id,
  });
  assert.equal(bornFanout.kind, "fanout");
  assert.equal(bornFanout.parent_session_id, parent.id);
});

test("systemSession creates a reusable system session per identity", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { task, story } = seed(store);

  const first = core.systemSession(task.id);
  assert.match(first.id, /^SES-/);
  assert.equal(first.harness, "system");
  assert.equal(first.agent_id, "system");
  assert.equal(first.external_session_id, "system");
  assert.equal(first.kind, "system");
  assert.equal(first.item_id, task.id);
  const again = core.systemSession(task.id);
  assert.equal(again.id, first.id);
  assert.equal(again.kind, "system");
  const otherItem = core.systemSession(story.id);
  assert.equal(otherItem.id, first.id);
  assert.equal(otherItem.item_id, story.id);
  assert.equal(otherItem.kind, "system");
});

test("createAttempt numbers attempts monotonically and sets heartbeat only for non-gated", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { story, task } = seed(store);
  const t2 = store.item.create({ kind: "task", parentId: story.id, title: "T2", emit: false });
  const session = core.ensureSession({ harness: "h", agentId: "a", externalSessionId: "s", itemId: task.id });

  const a1 = core.createAttempt({
    itemId: task.id, sessionId: session.id, status: "running", claimedAt: 1000,
    leaseSeconds: 60, consumerId: "c1", ownerInstance: "i1", leaseEpoch: 4,
    result: { summary: "s1" }, errorType: "e1", gateRecord: { type: "review" },
  });
  assert.match(a1.id, /^ATT-/);
  assert.equal(a1.item_id, task.id);
  assert.equal(a1.attempt_no, 1);
  assert.equal(a1.status, "running");
  assert.equal(a1.claimed_at, 1000);
  assert.equal(a1.heartbeat_at, 1000);
  assert.equal(a1.lease_seconds, 60);
  assert.equal(a1.expires_at, 61000);
  assert.equal(a1.ended_at, null);
  assert.equal(a1.result_summary, "s1");
  assert.equal(a1.error_type, "e1");
  assert.equal(a1.gate_type, "review");
  assert.equal(a1.consumer_id, "c1");
  assert.equal(a1.owner_instance, "i1");
  assert.equal(a1.lease_epoch, 4);

  core.endAttempt(a1.id, { status: "done", endedAt: 1500 });
  const a2 = core.createAttempt({
    itemId: task.id, sessionId: session.id, status: "gated", claimedAt: 2000, leaseSeconds: 30,
  });
  assert.equal(a2.attempt_no, 2);
  assert.equal(a2.heartbeat_at, null);
  assert.equal(a2.expires_at, 32000);
  assert.equal(a2.consumer_id, null);
  assert.equal(a2.owner_instance, null);
  assert.equal(a2.lease_epoch, 0);
  assert.equal(a2.gate_record_json, null);
  assert.equal(a2.result_json, null);

  const other = core.createAttempt({
    itemId: t2.id, sessionId: core.systemSession(t2.id).id, status: "running",
    claimedAt: 500, leaseSeconds: 10,
  });
  assert.equal(other.attempt_no, 1);
  assert.equal(other.expires_at, 10500);
});

test("endAttempt uses COALESCE to preserve or overwrite result fields and defaults endedAt", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { task } = seed(store);
  const session = core.ensureSession({ harness: "h", agentId: "a", externalSessionId: "s", itemId: task.id });
  const attempt = core.createAttempt({
    itemId: task.id, sessionId: session.id, claimedAt: 1000, leaseSeconds: 60,
    result: { summary: "initial" }, errorType: "initial-error", gateRecord: { type: "architecture" },
  });

  core.endAttempt(attempt.id, { status: "failed", endedAt: 2000 });
  let row = store.db.prepare("SELECT * FROM attempts WHERE id=?").get(attempt.id);
  assert.equal(row.status, "failed");
  assert.equal(row.ended_at, 2000);
  assert.deepEqual(JSON.parse(row.result_json), { summary: "initial" });
  assert.equal(row.error_type, "initial-error");
  assert.equal(row.gate_type, "architecture");

  core.endAttempt(attempt.id, {
    status: "done", endedAt: 3000, result: { summary: "final" },
    errorType: "timeout", gateRecord: { type: "release" },
  });
  row = store.db.prepare("SELECT * FROM attempts WHERE id=?").get(attempt.id);
  assert.equal(row.status, "done");
  assert.equal(row.ended_at, 3000);
  assert.equal(row.result_summary, "final");
  assert.equal(row.error_type, "timeout");
  assert.equal(row.gate_type, "release");

  const before = Date.now();
  core.endAttempt(attempt.id, { status: "cancelled" });
  const after = Date.now();
  row = store.db.prepare("SELECT * FROM attempts WHERE id=?").get(attempt.id);
  assert.equal(row.status, "cancelled");
  assert.ok(row.ended_at >= before && row.ended_at <= after);

  core.endAttempt("ATT-missing", { status: "done" });
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM attempts").get().n, 1);
});

test("liveAttempt returns only the attempt with ended_at null", (t) => {
  const store = makeStore(t);
  const core = coreFor(store);
  const { task } = seed(store);
  assert.equal(core.liveAttempt(task.id), null);

  const session = core.ensureSession({ harness: "h", agentId: "a", externalSessionId: "s", itemId: task.id });
  const a1 = core.createAttempt({ itemId: task.id, sessionId: session.id, claimedAt: 1000, leaseSeconds: 60 });
  assert.equal(core.liveAttempt(task.id).id, a1.id);
  assert.equal(core.liveAttempt("ITM-missing"), null);

  core.endAttempt(a1.id, { status: "released", endedAt: 1500 });
  assert.equal(core.liveAttempt(task.id), null);
  const a2 = core.createAttempt({ itemId: task.id, sessionId: session.id, claimedAt: 2000, leaseSeconds: 60 });
  assert.equal(core.liveAttempt(task.id).id, a2.id);
});

import { createStore } from "../../../../src/store/index.js";
import { recover } from "../../../../src/dispatch/core.js";
import { tempDb } from "./_helpers.js";

function makeStore(t) {
  const { dir, dbPath } = tempDb("winch-alias-");
  const store = createStore({ dbPath });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

function seedTask(store, { agent = "worker", harness = "test" } = {}) {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  return store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: agent, assigneeHarness: harness,
    consume: false,
  });
}

test("claim mints one session and one current alias; resolveKey finds it", (t) => {
  const store = makeStore(t);
  const task = seedTask(store);
  store.task.claim({ id: task.id, agentId: "worker", harness: "test", session: "ext-1" });
  const sess = store.session.forItem(task.id)[0];
  const current = store.session.current(sess.id);
  assert.equal(current.external_session_id, "ext-1");
  assert.equal(current.is_current, 1);
  const resolved = store.session.resolveKey("test:worker:ext-1");
  assert.equal(resolved.sessionId, sess.id);
  assert.equal(resolved.itemId, task.id);
  assert.equal(resolved.externalSessionId, "ext-1");
  assert.equal(store.session.resolveKey("test:worker:missing"), null);
});

test("session-key resolution keeps colons inside the external id", (t) => {
  const store = makeStore(t);
  const task = seedTask(store);
  store.task.claim({ id: task.id, agentId: "worker", harness: "test", session: "part:with:colons" });
  const resolved = store.session.resolveKey("test:worker:part:with:colons");
  assert.ok(resolved);
  assert.equal(resolved.externalSessionId, "part:with:colons");
});

test("rebind moves the current pointer and keeps old ids resolvable", (t) => {
  const store = makeStore(t);
  const task = seedTask(store);
  store.task.claim({ id: task.id, agentId: "worker", harness: "test", session: "ext-old" });
  const sess = store.session.forItem(task.id)[0];

  const result = store.session.rebind({
    sessionId: sess.id,
    harness: "test",
    agentId: "worker",
    externalSessionId: "ext-new",
    oldExternalSessionId: "ext-old",
  });
  assert.equal(result.isCurrent, true);
  assert.equal(store.session.forItem(task.id).length, 1, "no second winch session minted");

  const aliases = store.session.listExternal(sess.id);
  assert.deepEqual(aliases.map((a) => [a.external_session_id, a.is_current]).sort(), [
    ["ext-new", 1],
    ["ext-old", 0],
  ]);
  assert.equal(store.session.resolveKey("test:worker:ext-old").sessionId, sess.id);
  assert.equal(store.session.resolveKey("test:worker:ext-new").sessionId, sess.id);
  assert.equal(store.session.resolveKey("test:worker:ext-old").isCurrent, false);
  assert.equal(store.session.current(sess.id).external_session_id, "ext-new");

  // Idempotent retry: the same rebind stays a single current alias.
  store.session.rebind({
    sessionId: sess.id,
    harness: "test",
    agentId: "worker",
    externalSessionId: "ext-new",
    oldExternalSessionId: "ext-old",
  });
  const again = store.session.listExternal(sess.id);
  assert.equal(again.filter((a) => a.is_current === 1).length, 1);
  assert.equal(again.length, 2);
});

test("rebind refuses an external id owned by another winch session", (t) => {
  const store = makeStore(t);
  const first = seedTask(store);
  const second = seedTask(store);
  store.task.claim({ id: first.id, agentId: "worker", harness: "test", session: "ext-a" });
  store.task.claim({ id: second.id, agentId: "worker", harness: "test", session: "ext-b" });
  const sess = store.session.forItem(first.id)[0];
  assert.throws(
    () => store.session.rebind({ sessionId: sess.id, harness: "test", agentId: "worker", externalSessionId: "ext-b" }),
    /already belongs/,
  );
  assert.equal(store.session.current(sess.id).external_session_id, "ext-a");
});

test("recover returns the current alias after a fresh-fallback rebind", (t) => {
  const store = makeStore(t);
  const task = seedTask(store);
  store.task.claim({ id: task.id, agentId: "worker", harness: "test", session: "ext-old", consumerId: "c1" });
  const sess = store.session.forItem(task.id)[0];
  store.session.rebind({
    sessionId: sess.id, harness: "test", agentId: "worker",
    externalSessionId: "ext-fresh", oldExternalSessionId: "ext-old",
  });
  const recovered = recover(store, { harness: "test", consumerId: "c1", mutate: false });
  assert.equal(recovered.resume.length, 1);
  assert.equal(recovered.resume[0].sessionId, sess.id);
  assert.equal(recovered.resume[0].externalSessionId, "ext-fresh");
  assert.equal(recovered.resume[0].sessionKey, "test:worker:ext-fresh");
});

test("latest migration backfills an existing work session into the alias map", (t) => {
  const { dir, dbPath } = tempDb("winch-alias-migrate-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  {
    const db = new Database(dbPath);
    db.pragma("foreign_keys = OFF");
    for (let i = 0; i <= 18; i++) {
      const idx = String(i).padStart(4, "0");
      const entry = JSON.parse(readFileSync(new URL("../../../../.migrations/meta/_journal.json", import.meta.url), "utf8"))
        .entries.find((e) => e.idx === i);
      const sql = readFileSync(new URL(`../../../../.migrations/${entry.tag}.sql`, import.meta.url), "utf8");
      for (const stmt of sql.split("--> statement-breakpoint")) if (stmt.trim()) db.exec(stmt);
    }
    db.exec(`
      INSERT INTO items(id, kind, title, created_at) VALUES ('ITM-1', 'epic', 'E', 1000);
      INSERT INTO item_state(item_id, status, state_json, updated_at) VALUES ('ITM-1', 'in_progress', '{}', 1000);
      INSERT INTO work_sessions(id, item_id, harness, agent_id, external_session_id, kind, created_at)
        VALUES ('SES-legacy', 'ITM-1', 'claude', 'builder', 'ext-legacy', 'claim', 1000);
    `);
    db.exec(`CREATE TABLE IF NOT EXISTS __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC NOT NULL);
      INSERT INTO __drizzle_migrations(hash, created_at) VALUES ('0018-ledger', 1797185474934);`);
    db.close();
  }
  const store = createStore({ dbPath });
  t.after(() => store.close());
  const alias = store.session.findExternal({ harness: "claude", agentId: "builder", externalSessionId: "ext-legacy" });
  assert.equal(alias.session_id, "SES-legacy");
  assert.equal(alias.is_current, 1);
  assert.throws(() => store.db.prepare("SELECT external_session_id FROM work_sessions WHERE id='SES-legacy'").get(), /no such column/);
  assert.equal(store.db.prepare("PRAGMA table_info(work_sessions)").all().some((c) => c.name === "session_key"), false);
  assert.equal(store.session.resolveKey("claude:builder:ext-legacy").sessionId, "SES-legacy");
});
