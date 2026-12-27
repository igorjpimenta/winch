import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { runWatch, runResume, runNext, runHitl, runResolve } from "../../../../src/cli/items.js";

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

function hitlFixtures() {
  const child = {
    id: "TASK-1", title: "Review", status: "ready", acceptance: "ok",
    assignee_agent: "human", assignee_harness: "human_in_the_loop",
  };
  const doneChild = {
    id: "TASK-2", title: "Old review", status: "done", acceptance: null,
    assignee_agent: "human", assignee_harness: "human_in_the_loop",
  };
  const parent = { id: "TASK-P", title: "Parent", status: "blocked" };
  return { child, doneChild, parent };
}

function fakeItemApi(child, doneChild) {
  return {
    list({ kind }) {
      assert.equal(kind, "task");
      return [child, doneChild];
    },
  };
}

function fakeArtifactApi() {
  return {
    listFor(id) {
      if (id === "TASK-1") return [{ kind: "pr", uri: "u1", label: "PR" }];
      if (id === "TASK-P") return [
        { kind: "pr", uri: "u1", label: "duplicate" },
        { kind: "doc", uri: "u2", label: "spec" },
      ];
      return [];
    },
  };
}

function fakeDepApi() {
  return {
    listIncoming(id) {
      return id === "TASK-1" ? [{ from_id: "TASK-P" }] : [];
    },
  };
}

function fakeTaskApi(parent) {
  return {
    get(id) {
      return id === "TASK-P" ? parent : null;
    },
  };
}

function seedHitlResolution(store) {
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
  return { child };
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
  const { child, doneChild, parent } = hitlFixtures();
  let closed = false;
  const store = {
    item: fakeItemApi(child, doneChild),
    artifact: fakeArtifactApi(),
    dep: fakeDepApi(),
    task: fakeTaskApi(parent),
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

test("runResolve closes a HITL child and refuses non-HITL and missing tasks", (t) => {
  const { logs, errors, exits } = capture(t);
  const store = tempStore(t);
  const { child } = seedHitlResolution(store);
  const close = store.close.bind(store);
  store.close = () => {};
  runResolve({ rest: [child.id, "--note", "looks good"], openStore: () => store });
  const out = JSON.parse(logs[0]);
  assert.equal(out.ok, true);
  assert.equal(out.task.status, "done");
  assert.ok(out.doneTasks.includes(child.id));
  assert.equal(store.task.get(child.id).status, "done");
  close();

  assertNonHitlRefusal(errors, exits);

  assertMissingTaskRefusal(errors);
  assertUsageRefusal(errors, exits);
});

function assertNonHitlRefusal(errors, exits) {
  let closed = false;
  const nonHitl = {
    task: { get() { return { id: "TASK-9", assignee_agent: "builder" }; } },
    close() { closed = true; },
  };
  assert.throws(
    () => runResolve({ rest: ["TASK-9"], openStore: () => nonHitl }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /is not a HITL child/);
  assert.equal(closed, true);
}

function assertMissingTaskRefusal(errors) {
  assert.throws(
    () => runResolve({ rest: ["TASK-404"], openStore: () => ({ task: { get() { return null; } }, close() {} }) }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /not found: TASK-404/);
}

function assertUsageRefusal(errors, exits) {
  assert.throws(
    () => runResolve({ rest: [], openStore: () => { throw new Error("should not open"); } }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /usage: winch resolve/);
  assert.deepEqual(exits, [2, 2, 2]);
}
