import test from "node:test";
import assert from "node:assert/strict";
import { collectRoutes, add, isHuman, startEligible } from "../../../../src/dispatch/routes.js";

test("isHuman flags the reserved agent or harness", () => {
  assert.equal(isHuman("human", "atlas"), true);
  assert.equal(isHuman("atlas", "human_in_the_loop"), true);
  assert.equal(isHuman("atlas", "codex"), false);
});

test("add skips missing ids, agents and humans; defaults harness to *", () => {
  const out = [];
  add(out, { itemId: "t1", kind: "task", agent: "atlas", harness: null, reason: "r" });
  add(out, { itemId: "", kind: "task", agent: "atlas", harness: "*", reason: "r" });
  add(out, { itemId: "t1", kind: "task", agent: "", harness: "*", reason: "r" });
  add(out, { itemId: "t1", kind: "task", agent: "human", harness: "*", reason: "r" });
  assert.deepEqual(out, [{ itemId: "t1", kind: "task", agentId: "atlas", harness: "*", reason: "r" }]);
});

test("collectRoutes sends ready assignment to the item's assignee", () => {
  const out = [];
  collectRoutes(out, { kind: "task.assigned" }, { id: "t1", kind: "task", status: "ready", assigned: "atlas", assigneeHarness: "codex" });
  assert.deepEqual(out, [{ itemId: "t1", kind: "task", agentId: "atlas", harness: "codex", reason: "task.assigned" }]);
});

test("collectRoutes ignores non-ready rows and unknown kinds", () => {
  const out = [];
  collectRoutes(out, { kind: "task.assigned" }, { id: "t1", kind: "task", status: "in_progress", assigned: "atlas", assigneeHarness: "codex" });
  collectRoutes(out, { kind: "task.progressed" }, { id: "t1", kind: "task", status: "ready", assigned: "atlas", assigneeHarness: "codex" });
  assert.deepEqual(out, []);
});

test("collectRoutes routes an append to the epic when present", () => {
  const out = [];
  collectRoutes(out, { kind: "task.appended", epicId: "e9", epicCreatedBy: "planner", epicAssigneeHarness: "opencode" }, { id: "t1", kind: "task", status: "ready", createdBy: "atlas" });
  assert.deepEqual(out, [{ itemId: "e9", kind: "append", agentId: "planner", harness: "opencode", reason: "task.appended" }]);
});

test("collectRoutes routes epic completion as review", () => {
  const out = [];
  collectRoutes(out, { kind: "epic.completed" }, { id: "e1", kind: "epic", status: "done", createdBy: "planner" });
  assert.deepEqual(out, [{ itemId: "e1", kind: "review", agentId: "planner", harness: "*", reason: "epic.completed" }]);
  const out2 = [];
  collectRoutes(out2, { kind: "epic.completed" }, { id: "t1", kind: "task", status: "done" });
  assert.deepEqual(out2, []);
});

test("startEligible requires the same harness and a non-blocked item", () => {
  const store = { task: { get: (id) => id === "t1" ? { assignee_harness: "codex", status: "ready" } : null } };
  assert.equal(startEligible(store, "t1", "codex"), true);
  assert.equal(startEligible(store, "t1", "other"), false);
  assert.equal(startEligible(store, "t2", "codex"), false);
  const blocked = { task: { get: () => ({ assignee_harness: "codex", status: "blocked" }) } };
  assert.equal(startEligible(blocked, "t1", "codex"), false);
});
