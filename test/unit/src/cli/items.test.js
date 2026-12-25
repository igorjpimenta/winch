import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { runWatch, runResume, runNext, runHitl, runHitlResolve } from "../../../../src/cli/items.js";

function capture(t) {
  const originalLog = console.log;
  const originalError = console.error;
  const originalExit = process.exit;
  const originalExitCode = process.exitCode;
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
  });
  return { logs, errors, exits };
}

function tempStore(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-items-"));
  const store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return store;
}

test("runWatch prints the watcher tick and closes the store", (t) => {
  const { logs } = capture(t);
  const store = tempStore(t);
  let closed = false;
  const close = store.close.bind(store);
  store.close = () => { closed = true; close(); };
  runWatch({ rest: [], openStore: () => store });
  const out = JSON.parse(logs[0]);
  assert.equal(typeof out.ts, "number");
  assert.equal(Array.isArray(out.routed), true);
  assert.equal(closed, true);
});

test("runResume passes the task and actor and prints the result", (t) => {
  const { logs } = capture(t);
  const calls = [];
  let closed = false;
  const store = {
    task: {
      resumeGate(args) {
        calls.push(args);
        return { id: args.id, status: "ready" };
      },
    },
    close() { closed = true; },
  };
  runResume({ rest: ["TASK-1", "--actor", "reviewer"], openStore: () => store });
  assert.deepEqual(calls[0], { id: "TASK-1", actor: "reviewer" });
  assert.deepEqual(JSON.parse(logs[0]), { id: "TASK-1", status: "ready" });
  assert.equal(closed, true);
});

test("runResume defaults actor to operator and refuses missing or unresumable tasks", (t) => {
  const { errors, exits } = capture(t);
  let closed = false;
  const store = {
    task: { resumeGate(args) { assert.equal(args.actor, "operator"); return null; } },
    close() { closed = true; },
  };
  assert.throws(() => runResume({ rest: ["TASK-1"], openStore: () => store }), /exit:1/);
  assert.match(errors.at(-1), /not resumable: TASK-1/);
  assert.equal(closed, true);
  assert.throws(() => runResume({ rest: [], openStore: () => { throw new Error("should not open"); } }), /exit:2/);
  assert.match(errors.at(-1), /usage: winch resume/);
  assert.deepEqual(exits, [1, 2]);
});

test("runNext lists agent-ready tasks and excludes human HITL work", (t) => {
  const { logs } = capture(t);
  const store = tempStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const agentTask = store.task.create({
    storyId: story.id,
    title: "Agent work",
    status: "ready",
    assigned: "builder",
    assigneeHarness: "openclaw",
  });
  store.task.create({
    storyId: story.id,
    title: "Human review",
    status: "ready",
    assigned: "human",
    assigneeHarness: "human_in_the_loop",
  });
  runNext({ openStore: () => store });
  const rows = JSON.parse(logs[0]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].taskId, agentTask.id);
  assert.equal(rows[0].assigned, "builder");
  assert.equal(rows[0].story, story.id);
  assert.equal(rows[0].epic, epic.id);
});

test("runHitl lists open HITL children, dedupes parent artifacts and filters status", (t) => {
  const { logs } = capture(t);
  const child = {
    id: "TASK-1",
    title: "Review",
    status: "ready",
    acceptance: "ok",
    assignee_agent: "human",
    assignee_harness: "human_in_the_loop",
  };
  const doneChild = {
    id: "TASK-2",
    title: "Old review",
    status: "done",
    acceptance: null,
    assignee_agent: "human",
    assignee_harness: "human_in_the_loop",
  };
  const parent = { id: "TASK-P", title: "Parent", status: "blocked" };
  let closed = false;
  const store = {
    item: {
      list({ kind }) {
        assert.equal(kind, "task");
        return [child, doneChild];
      },
    },
    artifact: {
      listFor(id) {
        if (id === "TASK-1") return [{ kind: "pr", uri: "u1", label: "PR" }];
        if (id === "TASK-P") return [
          { kind: "pr", uri: "u1", label: "duplicate" },
          { kind: "doc", uri: "u2", label: "spec" },
        ];
        return [];
      },
    },
    dep: {
      listIncoming(id) {
        return id === "TASK-1" ? [{ from_id: "TASK-P" }] : [];
      },
    },
    task: {
      get(id) {
        return id === "TASK-P" ? parent : null;
      },
    },
    close() { closed = true; },
  };
  runHitl({ rest: [], openStore: () => store });
  const rows = JSON.parse(logs[0]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].taskId, "TASK-1");
  assert.deepEqual(rows[0].parents.map((p) => p.id), ["TASK-P"]);
  assert.deepEqual(rows[0].artifacts.map((a) => [a.uri, a.via ?? null]), [["u1", null], ["u2", "TASK-P"]]);
  assert.equal(closed, true);

  const store2 = { ...store, close() { closed = true; } };
  runHitl({ rest: ["--status", "done"], openStore: () => store2 });
  assert.deepEqual(JSON.parse(logs[1]).map((r) => r.taskId), ["TASK-2"]);
});

test("runHitl resolve closes an artifact HITL child and rejects flags/unknowns", async (t) => {
  const { logs, errors, exits } = capture(t);
  const store = tempStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const parent = store.task.create({
    storyId: story.id,
    title: "Parent",
    status: "in_progress",
    assigned: "builder",
    assigneeHarness: "openclaw",
  });
  const child = store.task.create({
    storyId: story.id,
    title: "Review",
    status: "ready",
    assigned: "human",
    assigneeHarness: "human_in_the_loop",
    executionKind: "gate",
    childKey: "hitl:pr:test",
  });
  store.dep.addRaw({ fromId: parent.id, toId: child.id });
  const close = store.close.bind(store);
  store.close = () => {};
  await runHitlResolve({ rest: [child.id, "--note", "looks good"], openStore: () => store });
  const out = JSON.parse(logs[0]);
  assert.equal(out.ok, true);
  assert.equal(out.task.status, "done");
  assert.ok(out.doneTasks.includes(child.id));
  assert.equal(store.task.get(child.id).status, "done");
  close();

  let closed = false;
  const nonHitl = {
    task: { get() { return { id: "TASK-9", assignee_agent: "builder" }; } },
    close() { closed = true; },
  };
  await assert.rejects(
    () => runHitlResolve({ rest: ["TASK-9"], openStore: () => nonHitl }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /is not a HITL child/);
  assert.equal(closed, true);

  const artifactFlags = tempStore(t);
  const artEpic = artifactFlags.epic.create({ title: "E2" });
  const artStory = artifactFlags.story.create({ epicId: artEpic.id, title: "S2", status: "in_progress" });
  const artChild = artifactFlags.task.create({
    storyId: artStory.id, title: "Review2", status: "ready",
    assigned: "human", assigneeHarness: "human_in_the_loop", executionKind: "gate",
  });
  const closeArt = artifactFlags.close.bind(artifactFlags);
  artifactFlags.close = () => {};
  await assert.rejects(
    () => runHitlResolve({ rest: [artChild.id, "--approve"], openStore: () => artifactFlags }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /flags_not_allowed/);
  assert.equal(artifactFlags.task.get(artChild.id).status, "ready");
  closeArt();

  await assert.rejects(
    () => runHitlResolve({ rest: ["TASK-404"], openStore: () => ({ task: { get() { return null; } }, close() {} }) }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /not found: TASK-404/);
  await assert.rejects(
    () => runHitlResolve({ rest: [], openStore: () => { throw new Error("should not open"); } }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /usage: winch hitl resolve/);
  assert.deepEqual(exits, [2, 2, 2, 2]);
});

test("runHitl resolve lists approval details and decides/denies with strict flags", async (t) => {
  const { logs, errors, exits } = capture(t);
  const store = tempStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const target = store.task.create({
    storyId: story.id, title: "Target", status: "ready",
    assigned: "builder", assigneeHarness: "test",
  });
  const origin = { harness: "test", agent: "builder", session: "sess-1" };
  const pending = store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: target.id, comment: "x", winch_agent: "ignored" },
    origin,
    targetItemId: target.id,
    serverId: "SRV-missing",
  });
  const close = store.close.bind(store);
  store.close = () => {};

  runHitl({ rest: [], openStore: () => store });
  const rows = JSON.parse(logs[0]);
  const row = rows.find((r) => r.taskId === pending.hitlItemId);
  assert.ok(row);
  assert.equal(row.approvalId, pending.id);
  assert.equal(row.approval.id, pending.id);
  assert.equal(row.approval.tool, "backlog_update");
  assert.deepEqual(row.approval.args, { taskId: target.id, comment: "x" });
  assert.deepEqual(row.approval.origin, origin);
  assert.equal(row.approval.target, target.id);
  assert.equal(row.approval.status, "pending");

  await assert.rejects(
    () => runHitlResolve({ rest: [pending.hitlItemId], openStore: () => store }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /decision_required/);
  assert.equal(store.approval.get(pending.id).status, "pending");

  await assert.rejects(
    () => runHitlResolve({ rest: [pending.hitlItemId, "--approve", "--deny"], openStore: () => store }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /flag_conflict/);
  assert.equal(store.approval.get(pending.id).status, "pending");

  await runHitlResolve({ rest: [pending.hitlItemId, "--approve", "--note", "ship it"], openStore: () => store });
  const decided = JSON.parse(logs.at(-1));
  assert.equal(decided.ok, true);
  assert.equal(decided.approvalId, pending.id);
  assert.equal(decided.decision, "approved");
  assert.equal(decided.note, "ship it");
  assert.equal(decided.notify.ok, true);
  assert.equal(decided.notify.reason, "no_endpoint");
  assert.equal(store.approval.get(pending.id).status, "approved");
  assert.equal(store.task.get(pending.hitlItemId).status, "in_progress");

  await assert.rejects(
    () => runHitlResolve({ rest: [pending.hitlItemId, "--deny"], openStore: () => store }),
    /exit:1/,
  );
  assert.match(errors.at(-1), /already_decided/);
  assert.equal(store.approval.get(pending.id).status, "approved");
  close();
  assert.deepEqual(exits, [2, 2, 1]);
});

test("runHitl --status filters approval status as well as task status", (t) => {
  const { logs } = capture(t);
  const store = tempStore(t);
  const origin = { harness: "test", agent: "a", session: "s" };
  const pending = store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: "TASK-x" },
    origin,
    targetItemId: null,
    serverId: "SRV-1",
  });
  runHitl({ rest: ["--status", "pending"], openStore: () => store });
  const rows = JSON.parse(logs[0]);
  assert.deepEqual(rows.map((r) => r.taskId), [pending.hitlItemId]);
});

test("runHitl resolve warns and exits nonzero when notify fails after committing the decision", async (t) => {
  const { logs, errors } = capture(t);
  const store = tempStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const target = store.task.create({
    storyId: story.id, title: "Target", status: "ready",
    assigned: "builder", assigneeHarness: "test",
  });
  const pending = store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: target.id, comment: "x" },
    origin: { harness: "test", agent: "builder", session: "sess-1" },
    targetItemId: target.id,
    serverId: "SRV-notify",
  });
  store.runtimeEndpoint.upsert({
    id: "SRV-notify", baseUrl: "http://127.0.0.1:59999", token: "tok", pid: 1, startedAt: 1,
  });
  const close = store.close.bind(store);
  store.close = () => {};
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched += 1;
    return { ok: false, status: 503, json: async () => ({ error: "down" }) };
  };
  try {
    process.exitCode = 0;
    await runHitlResolve({ rest: [pending.hitlItemId, "--deny", "--note", "no"], openStore: () => store });
    assert.ok(fetched >= 1);
    assert.equal(process.exitCode, 1);
    assert.match(errors.at(-1), /approval notify failed after commit/);
    const out = JSON.parse(logs.at(-1));
    assert.equal(out.ok, true);
    assert.equal(out.decision, "denied");
    assert.equal(out.notify.ok, false);
    assert.equal(out.notify.reason, "http_error");
    assert.equal(store.approval.get(pending.id).status, "denied");
    assert.equal(store.task.get(pending.hitlItemId).status, "cancelled");
    assert.equal(store.task.get(target.id).status, "ready");
  } finally {
    globalThis.fetch = originalFetch;
    close();
  }
});

test("runHitl hides owner polls, lists human escalations and expires stale owner TTL", (t) => {
  const { logs } = capture(t);
  const store = tempStore(t);
  const epic = store.epic.create({ title: "E", status: "in_progress", createdBy: "planner" });
  store.webhook.upsert({
    topic: "dispatch", id: "wh-test", harness: "test",
    url: "http://127.0.0.1:1/wake", bearer: "tok",
  });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const target = store.task.create({
    storyId: story.id, title: "Target", status: "ready",
    assigned: "builder", assigneeHarness: "test",
  });
  store.task.claim({ id: target.id, agentId: "builder", harness: "test", session: "s1" });
  const origin = { harness: "test", agent: "builder", session: "s1" };
  const old = store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: target.id, comment: "old" },
    origin, targetItemId: target.id, serverId: "SRV-1",
    at: Date.now() - 700000,
  });
  const fresh = store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: target.id, comment: "fresh" },
    origin, targetItemId: target.id, serverId: "SRV-1",
    at: Date.now(),
  });
  assert.equal(old.stage, "owner");
  assert.equal(fresh.stage, "owner");
  const realClose = store.close.bind(store);
  store.close = () => {};
  try {
    runHitl({ rest: [], openStore: () => store });
    let rows = JSON.parse(logs.at(-1));
    assert.deepEqual(rows.map((r) => r.taskId), [old.hitlItemId]);
    assert.equal(rows[0].stage, "human");
    assert.equal(rows[0].status, "ready");
    assert.equal(rows[0].ownerAgent, "planner");
    assert.equal(rows[0].approval.stage, "human");
    assert.equal(rows[0].approval.ownerAgent, "planner");
    assert.equal(rows[0].approval.ownerHarness, "*");
    assert.equal(rows[0].approval.escalationReason, "ttl");
    assert.equal(store.approval.get(old.id).stage, "human");

    runHitl({ rest: ["--status", "owner"], openStore: () => store });
    rows = JSON.parse(logs.at(-1));
    assert.deepEqual(rows.map((r) => r.taskId), [fresh.hitlItemId]);
    assert.equal(rows[0].stage, "owner");
    assert.equal(rows[0].approval.stage, "owner");
    assert.ok(rows[0].approval.expiresAt > Date.now());

    runHitl({ rest: ["--status", "human"], openStore: () => store });
    rows = JSON.parse(logs.at(-1));
    assert.deepEqual(rows.map((r) => r.taskId), [old.hitlItemId]);
  } finally {
    realClose();
  }
});

test("runHitl resolve refuses non-human stages and a mirror decision is re-woken without notify", async (t) => {
  const { logs, errors } = capture(t);
  const store = tempStore(t);
  const epic = store.epic.create({ title: "E", status: "in_progress", createdBy: "planner" });
  store.webhook.upsert({
    topic: "dispatch", id: "wh-test", harness: "test",
    url: "http://127.0.0.1:1/wake", bearer: "tok",
  });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const target = store.task.create({
    storyId: story.id, title: "Target", status: "ready",
    assigned: "builder", assigneeHarness: "test",
  });
  store.task.claim({ id: target.id, agentId: "builder", harness: "test", session: "s1" });
  const pending = store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: target.id, comment: "mirror me" },
    origin: { harness: "test", agent: "builder", session: "s1" },
    targetItemId: target.id, serverId: "SRV-1",
    at: Date.now(),
  });
  const realClose = store.close.bind(store);
  store.close = () => {};
  try {
    await assert.rejects(
      () => runHitlResolve({ rest: [pending.hitlItemId, "--approve"], openStore: () => store }),
      /exit:1/,
    );
    assert.match(errors.at(-1), /not_human_stage/);
    assert.equal(store.approval.get(pending.id).stage, "owner");
    assert.equal(store.approval.get(pending.id).status, "pending");

    store.approval.answer({
      approvalId: pending.id, agent: "planner",
      decision: "deny", confidence: 0.2, note: "unsure",
    });
    assert.equal(store.approval.get(pending.id).stage, "human");

    await runHitlResolve({
      rest: [pending.hitlItemId, "--deny", "--note", "human deny"],
      openStore: () => store,
    });
    const mirror = JSON.parse(logs.at(-1));
    assert.equal(mirror.ok, true);
    assert.equal(mirror.approvalId, pending.id);
    assert.equal(mirror.taskId, pending.hitlItemId);
    assert.equal(mirror.decision, "denied");
    assert.equal(mirror.status, "pending");
    assert.equal(mirror.stage, "mirror");
    assert.equal(mirror.decider, "operator");
    assert.equal(mirror.note, "human deny");
    assert.equal(mirror.task.status, "backlog");
    assert.equal(mirror.targetRestored, false);
    assert.equal(mirror.mirrorRequired, true);
    assert.equal(mirror.rewoken.agent, "planner");
    assert.equal(mirror.rewoken.harness, "*");
    assert.ok(mirror.rewoken.admissionId);
    assert.equal(mirror.notified, false);
    assert.equal(mirror.notify, null);
    assert.equal(store.task.get(target.id).status, "blocked");
    const row = store.approval.get(pending.id);
    assert.equal(row.stage, "mirror");
    assert.equal(row.status, "pending");
    assert.equal(row.humanDecision, "denied");
    assert.equal(row.humanDecider, "operator");
    assert.equal(row.humanNote, "human deny");
    const queued = store.admission.queued("test").find((r) => r.item_id === pending.hitlItemId);
    assert.ok(queued);
    assert.equal(queued.kind, "poll");
    assert.equal(queued.id, mirror.rewoken.admissionId);

    runHitl({ rest: ["--status", "mirror"], openStore: () => store });
    const listed = JSON.parse(logs.at(-1));
    assert.deepEqual(listed.map((r) => r.taskId), [pending.hitlItemId]);
    assert.equal(listed[0].stage, "mirror");
    assert.equal(listed[0].approval.humanDecision, "denied");

    await assert.rejects(
      () => runHitlResolve({ rest: [pending.hitlItemId, "--approve"], openStore: () => store }),
      /exit:1/,
    );
    assert.match(errors.at(-1), /not_human_stage/);
    assert.equal(store.approval.get(pending.id).stage, "mirror");
  } finally {
    realClose();
  }
});

test("runHitl stats prints approval telemetry and validates --since-ms", (t) => {
  const { logs, errors, exits } = capture(t);
  const calls = [];
  let closed = false;
  const store = {
    approval: {
      stats(opts) {
        calls.push(opts);
        return { total: 0, since: opts.since, status: { pending: 0, approved: 0, denied: 0 } };
      },
    },
    close() { closed = true; },
  };
  runHitl({ rest: ["stats", "--since-ms", "500"], openStore: () => store });
  assert.deepEqual(calls[0], { since: 500 });
  assert.equal(JSON.parse(logs[0]).since, 500);
  assert.equal(closed, true);

  assert.throws(() => runHitl({ rest: ["stats", "--since-ms", "abc"], openStore: () => store }), /exit:2/);
  assert.match(errors.at(-1), /--since-ms must be a non-negative integer/);
  assert.deepEqual(exits, [2]);
});
