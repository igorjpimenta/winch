// permission-prompt.test.js — the MCP permission host used by Claude's
// --permission-prompt-tool. Pre-ownership prompts deny immediately; owned
// prompts wait indefinitely, heartbeat, and return the operator decision to
// the same child.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createStore } from "../../../../src/store/index.js";
import { createPermissionPromptHandler, decisionForRequest } from "../../../../src/tools/permission-prompt.js";
import { tempDb } from "../store/_helpers.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeStore(t) {
  const { dir, dbPath } = tempDb("winch-pp-");
  const store = createStore({
    dbPath,
    config: { hitlPollMs: 10, hitlHeartbeatMs: 15, hitlWaiterStaleMs: 1000 },
  });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

function seedClaimed(store) {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: "atlas", assigneeHarness: "test",
  });
  store.task.claim({ id: task.id, agentId: "atlas", harness: "test", session: "sess-atlas", consumerId: "c1" });
  return { task, attempt: store.attempt.list({ itemId: task.id, live: true })[0] };
}

const IDENTITY = { harness: "test", agent: "atlas", session: "sess-atlas", consumer: "c1" };

async function waitForRow(store, id) {
  for (let i = 0; i < 200; i++) {
    const row = store.hitl.get(id);
    if (row) return row;
    await sleep(5);
  }
  throw new Error("timeout waiting for hitl row");
}

function parse(result) {
  return JSON.parse(result.content[0].text);
}

test("pre-ownership permission prompts deny immediately without creating a row", async (t) => {
  const store = makeStore(t);
  const handler = createPermissionPromptHandler({ store, logger: null });
  const res = await handler.handle(
    { tool_name: "Bash", tool_use_id: "tu-pre", input: { command: "ls" } },
    { harness: "test", agent: "atlas", session: "never-claimed", consumer: null },
  );
  assert.deepEqual(parse(res), {
    behavior: "deny",
    message: "claim or accept the wake before requesting tools",
    interrupt: false,
  });
  assert.equal(store.hitl.list().length, 0);
});

test("allowed permission returns the exact original input to the waiting child", async (t) => {
  const store = makeStore(t);
  seedClaimed(store);
  const handler = createPermissionPromptHandler({ store, logger: null });
  const input = { command: "echo hi", nested: { b: 2, a: 1 } };
  const pending = handler.handle(
    { tool_name: "Bash", tool_use_id: "tu-allow", input },
    IDENTITY,
  );
  let row = null;
  for (let i = 0; i < 200 && !row; i++) {
    row = store.hitl.list({ kind: "permission" })[0] ?? null;
    if (!row) await sleep(5);
  }
  assert.ok(row, "row created");
  assert.equal(row.status, "pending");
  store.hitl.decidePermission({ id: row.id, decision: "allow" });
  const res = parse(await pending);
  assert.equal(res.behavior, "allow");
  assert.deepEqual(res.updatedInput, input);
  assert.equal(store.hitl.get(row.id).status, "allowed");
});

test("denied permission returns the note and only interrupts when asked", async (t) => {
  const store = makeStore(t);
  seedClaimed(store);
  const handler = createPermissionPromptHandler({ store, logger: null });
  const pending = handler.handle(
    { tool_name: "Bash", tool_use_id: "tu-deny", input: { command: "rm -rf x" } },
    IDENTITY,
  );
  let row;
  for (let i = 0; i < 200; i++) {
    row = store.hitl.list({ kind: "permission" })[0];
    if (row) break;
    await sleep(5);
  }
  assert.ok(row);
  store.hitl.decidePermission({ id: row.id, decision: "deny", note: "not allowed", interrupt: false });
  const res = parse(await pending);
  assert.deepEqual(res, { behavior: "deny", message: "not allowed", interrupt: false });
});

test("a poll waits for an operator answer and returns allow with updatedInput", async (t) => {
  const store = makeStore(t);
  seedClaimed(store);
  const handler = createPermissionPromptHandler({ store, logger: null });
  const input = {
    questions: [
      { question: "Which color?", header: "Color", options: [{ label: "Red" }, { label: "Blue" }] },
    ],
  };
  const pending = handler.handle(
    { tool_name: "AskUserQuestion", tool_use_id: "tu-poll", input },
    IDENTITY,
  );
  let row;
  for (let i = 0; i < 200; i++) {
    row = store.hitl.list({ kind: "poll" })[0];
    if (row) break;
    await sleep(5);
  }
  assert.ok(row);
  store.hitl.answerPoll({ id: row.id, answers: { "Which color?": "Blue" }, response: "chosen" });
  const res = parse(await pending);
  assert.equal(res.behavior, "allow");
  assert.deepEqual(res.updatedInput.questions, input.questions);
  assert.deepEqual(res.updatedInput.answers, { "Which color?": "Blue" });
  assert.equal(res.updatedInput.response, "chosen");
});

test("a stale-ownership heartbeat cancels the request and returns deny with stop instruction", async (t) => {
  const store = makeStore(t);
  const { attempt } = seedClaimed(store);
  const handler = createPermissionPromptHandler({ store, logger: null });
  const pending = handler.handle(
    { tool_name: "Bash", tool_use_id: "tu-stale", input: { command: "ls" } },
    IDENTITY,
  );
  let row;
  for (let i = 0; i < 200; i++) {
    row = store.hitl.list({ kind: "permission" })[0];
    if (row) break;
    await sleep(5);
  }
  assert.ok(row);
  store.db.prepare("UPDATE attempts SET ended_at=?, status='failed' WHERE id=?").run(Date.now(), attempt.id);
  const res = parse(await pending);
  assert.equal(res.behavior, "deny");
  assert.equal(res.interrupt, true);
  assert.match(res.message, /stale ownership/);
  assert.equal(store.hitl.get(row.id).status, "cancelled");
});

test("decisionForRequest formats cancelled and undecided rows fail-closed", () => {
  const cancelled = decisionForRequest({ status: "cancelled", decision_note: "winch: stale ownership — stop working on this item." });
  assert.equal(cancelled.behavior, "deny");
  assert.equal(cancelled.interrupt, true);
  const missing = decisionForRequest(null);
  assert.equal(missing.behavior, "deny");
  assert.equal(missing.interrupt, false);
});
