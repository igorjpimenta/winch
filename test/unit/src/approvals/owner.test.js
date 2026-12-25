import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStore } from "../store/_helpers.js";
import {
  extractApprovalTarget,
  ownerRouteAvailable,
  resolveApprovalOwner,
} from "../../../../src/approvals/owner.js";

function seedOwned(store, { createdBy = "planner", epicHarness = null } = {}) {
  const epic = store.epic.create({ title: "E", createdBy });
  if (epicHarness) {
    store.db.prepare("UPDATE item_state SET assignee_harness=?, assignee_agent='planner' WHERE item_id=?")
      .run(epicHarness, epic.id);
  }
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: "worker-a", assigneeHarness: "test",
  });
  return { epic, story, task };
}

test("extractApprovalTarget reads top-level keys in order then nested capability args", (t) => {
  const store = makeStore(t);
  const { epic, story, task } = seedOwned(store);
  assert.equal(extractApprovalTarget(store, { taskId: task.id, epicId: epic.id }), task.id);
  assert.equal(extractApprovalTarget(store, { taskId: "ITM-missing", storyId: story.id }), story.id);
  assert.equal(extractApprovalTarget(store, { id: epic.id }), epic.id);
  assert.equal(extractApprovalTarget(store, { args: { epicId: epic.id } }), epic.id);
  assert.equal(extractApprovalTarget(store, { epicId: "ITM-missing", args: { taskId: task.id } }), task.id);
  assert.equal(extractApprovalTarget(store, { args: { taskId: "ITM-missing" } }), null);
  assert.equal(extractApprovalTarget(store, { args: null, taskId: 12 }), null);
  assert.equal(extractApprovalTarget(store, []), null);
});

test("resolveApprovalOwner follows target, epic creator and assignee harness", (t) => {
  const store = makeStore(t);
  const { epic, story, task } = seedOwned(store);
  const origin = { harness: "test", agent: "worker-a", session: "s1" };
  assert.deepEqual(resolveApprovalOwner(store, { taskId: task.id }, origin), {
    targetItemId: task.id,
    scopeItemId: task.id,
    epicId: epic.id,
    ownerAgent: "planner",
    ownerHarness: "*",
  });
  assert.equal(resolveApprovalOwner(store, { storyId: story.id }, origin).ownerAgent, "planner");
  assert.equal(resolveApprovalOwner(store, { epicId: epic.id }, origin).epicId, epic.id);
  const nested = resolveApprovalOwner(store, {
    capability: "repo", verb: "pr_open", args: { epicId: epic.id },
  }, origin);
  assert.equal(nested.targetItemId, epic.id);
  assert.equal(nested.ownerAgent, "planner");

  store.db.prepare("UPDATE item_state SET assignee_harness='opencode', assignee_agent='planner' WHERE item_id=?")
    .run(epic.id);
  assert.equal(resolveApprovalOwner(store, { taskId: task.id }, origin).ownerHarness, "opencode");
});

test("resolveApprovalOwner falls back to the origin session's bound item", (t) => {
  const store = makeStore(t);
  const { epic, task } = seedOwned(store, { createdBy: "planner", epicHarness: "opencode" });
  store.session.ensure({
    harness: "test", agentId: "worker-a", externalSessionId: "sess-bound",
    itemId: task.id, kind: "claim",
  });
  const resolved = resolveApprovalOwner(store, {}, {
    harness: "test", agent: "worker-a", session: "sess-bound",
  });
  assert.equal(resolved.targetItemId, null);
  assert.equal(resolved.scopeItemId, task.id);
  assert.equal(resolved.epicId, epic.id);
  assert.equal(resolved.ownerAgent, "planner");
  assert.equal(resolved.ownerHarness, "opencode");

  const other = resolveApprovalOwner(store, {}, {
    harness: "test", agent: "worker-a", session: "sess-other",
  });
  assert.equal(other.ownerAgent, null);
  assert.equal(other.ownerHarness, null);
  assert.equal(other.targetItemId, null);
});

test("resolveApprovalOwner treats a missing or reserved creator as ownerless", (t) => {
  const store = makeStore(t);
  const origin = { harness: "test", agent: "worker-a", session: "s1" };
  const unowned = seedOwned(store, { createdBy: null });
  assert.equal(resolveApprovalOwner(store, { taskId: unowned.task.id }, origin).ownerAgent, null);
  const humanEpic = seedOwned(store, { createdBy: "human" });
  assert.equal(resolveApprovalOwner(store, { taskId: humanEpic.task.id }, origin).ownerAgent, null);
});

test("ownerRouteAvailable checks enabled dispatch subscriptions for the harness", (t) => {
  const store = makeStore(t);
  assert.equal(ownerRouteAvailable(store, "*"), false);
  assert.equal(ownerRouteAvailable(store, "opencode"), false);
  assert.equal(ownerRouteAvailable(store, null), false);

  store.webhook.upsert({
    topic: "dispatch", id: "wh-oc", harness: "opencode",
    url: "http://127.0.0.1:1/wake", bearer: "tok",
  });
  store.webhook.upsert({
    topic: "usage", id: "wh-usage", harness: "openclaw",
    url: "http://127.0.0.1:2/usage", bearer: "tok",
  });
  assert.equal(ownerRouteAvailable(store, "opencode"), true);
  assert.equal(ownerRouteAvailable(store, "openclaw"), false, "other topics do not route wakes");
  assert.equal(ownerRouteAvailable(store, "*"), true, "wildcard owners match any enabled dispatch row");

  store.webhook.upsert({
    topic: "dispatch", id: "wh-oc2", harness: "openclaw",
    url: "http://127.0.0.1:3/wake", bearer: "tok",
  });
  assert.equal(ownerRouteAvailable(store, "openclaw"), true);
  store.webhook.disable({ topic: "dispatch", id: "wh-oc2" });
  assert.equal(ownerRouteAvailable(store, "openclaw"), false, "disabled subscriptions take no wakes");
  assert.equal(ownerRouteAvailable(store, "opencode"), true);
});
