// read.test.js — read.js: one read tool; the row's kind selects the level.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, WORKER } from "./_harness.js";

let h;
beforeEach(() => { h = makeHarness("winch-read-"); });
afterEach(() => h.teardown());

test("a task read returns the record a worker needs, without claiming", async () => {
  const epic = h.store.epic.create({ title: "E-get", description: "epic body", acceptance: "EP-AC", status: "in_progress", priority: 80 });
  const story = h.store.story.create({ epicId: epic.id, title: "S-get", description: "story body", acceptance: "AC-get", status: "in_progress", priority: 70 });
  const task = h.store.task.create({ storyId: story.id, title: "T-get", description: "task body", status: "ready", executionKind: "manual", assigned: "atlas", assigneeHarness: "test" });
  const res = await h.call("backlog_get", { id: task.id });
  assert.equal(res.details.status, "ok");
  assert.equal(res.details.level, "task");
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.task.description, "task body");
  assert.equal(body.story.acceptance, "AC-get");
  assert.equal(body.story.description, "story body");
  assert.equal(body.epic.id, epic.id);
  assert.equal(body.readiness.ready, true);
  assert.deepEqual(body.readiness.blockers, []);
  assert.match(body.brief, /AC-get/);
  assert.equal(h.store.task.get(task.id).status, "ready");
  assert.equal(h.store.task.get(task.id).assigned, "atlas");
});

test("a task read explains why it is not ready for this agent", async () => {
  const epic = h.store.epic.create({ title: "E-get2", status: "in_progress" });
  const story = h.store.story.create({ epicId: epic.id, title: "S-get2", status: "in_progress", acceptance: "AC-2" });
  const dep = h.store.task.create({ storyId: story.id, title: "T-dep", status: "ready", executionKind: "manual", assigned: "atlas", assigneeHarness: "test" });
  const task = h.store.task.create({ storyId: story.id, title: "T-blocked", status: "ready", executionKind: "manual", assigned: "atlas", assigneeHarness: "test", tags: ["gpu"] });
  const { addDep } = await import("../../../../src/store/deps/policy.js");
  assert.ok(addDep(h.store, task.id, dep.id).ok);
  const mine = JSON.parse((await h.call("backlog_get", { id: task.id, capabilities: ["gpu"] })).content[0].text);
  assert.equal(mine.readiness.ready, false);
  assert.ok(mine.readiness.blockers.includes("task dependencies unresolved"));
  assert.equal(mine.dependencies[0].id, dep.id);
  const foreign = JSON.parse((await h.call("backlog_get", { id: task.id }, WORKER)).content[0].text);
  assert.equal(foreign.level, "task");
});

test("a story read returns its tasks, parent epic and artifacts", async () => {
  const { epic, story, task } = h.seedReadyTask();
  h.store.db.prepare("INSERT INTO item_events(item_id,from_status,to_status,actor,note,created_at) VALUES(?,?,?,?,?,?)")
    .run(task.id, "ready", "ready", "atlas", "artifact: https://example.test/a", Date.now());
  const res = await h.call("backlog_get", { id: story.id });
  assert.equal(res.details.level, "story");
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.story.acceptance, "AC-1");
  assert.equal(body.epic.id, epic.id);
  assert.equal(body.tasks.length, 1);
  assert.deepEqual(body.artifacts, ["https://example.test/a"]);
});

test("an epic read returns the tree a reviewer needs", async () => {
  const epic = h.store.epic.create({ title: "E-rev", acceptance: "EA", status: "in_progress" });
  const story = h.store.story.create({ epicId: epic.id, title: "S-rev", acceptance: "SA", status: "in_progress" });
  const t1 = h.store.task.create({ storyId: story.id, title: "built", status: "done", executionKind: "manual" });
  h.store.task.update(t1.id, { result_summary: "ok" });
  h.store.task.create({ storyId: story.id, title: "pending", status: "ready", executionKind: "manual", assigned: "atlas", assigneeHarness: "test" });
  const res = await h.call("backlog_get", { id: epic.id });
  assert.equal(res.details.level, "epic");
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.epic.acceptance, "EA");
  assert.equal(body.stories[0].acceptance, "SA");
  assert.equal(body.summary.tasks, 2);
  assert.equal(body.summary.done, 1);
  assert.equal(body.stories[0].tasks.find((t) => t.id === t1.id).result_summary, "ok");
});

test("unknown and missing ids are refused, and no id at all is a rejection", async () => {
  assert.equal((await h.call("backlog_get", { id: "EPIC-nope" })).details.reason, "not_found");
  assert.equal((await h.call("backlog_get", { id: "STORY-nope" })).details.reason, "not_found");
  assert.equal((await h.call("backlog_get", { id: "TASK-nope" })).details.reason, "not_found");
  assert.equal((await h.call("backlog_get", {})).details.reason, "rejected");
});

test("approval tasks and direct epic tasks are readable without story blockers", async () => {
  const epic = h.store.epic.create({ title: "E-approval", status: "in_progress" });
  const target = h.store.task.create({
    parentId: epic.id, title: "direct", status: "ready",
    executionKind: "manual", assigned: "atlas", assigneeHarness: "test",
  });
  const approval = h.store.approval.createPending({
    toolName: "backlog_update",
    args: { taskId: target.id, comment: "gated" },
    origin: { harness: "test", agent: "atlas", session: "s1" },
    targetItemId: target.id,
    serverId: "SRV-1",
  });
  const epicBody = JSON.parse((await h.call("backlog_get", { id: epic.id })).content[0].text);
  assert.ok(epicBody.tasks.some((t) => t.id === target.id));

  const approvalRes = await h.call("backlog_get", { id: approval.hitlItemId });
  assert.equal(approvalRes.details.level, "task");
  const approvalBody = JSON.parse(approvalRes.content[0].text);
  assert.equal(approvalBody.task.execution_kind, "approval");
  assert.equal(approvalBody.approval.id, approval.id);
  assert.deepEqual(approvalBody.approval.origin, { harness: "test", agent: "atlas", session: "s1" });
  assert.equal(approvalBody.approval.targetItemId, target.id);
  assert.ok(!approvalBody.readiness.blockers.includes("story missing"));
  assert.equal(approvalBody.story, null);

  const rootApproval = h.store.approval.createPending({
    toolName: "backlog_plan",
    args: { epic: { title: "new" } },
    origin: { harness: "test", agent: "atlas", session: "s1" },
    targetItemId: null,
    serverId: "SRV-1",
  });
  const rootBody = JSON.parse((await h.call("backlog_get", { id: rootApproval.hitlItemId })).content[0].text);
  assert.equal(rootBody.task.parent_id, null);
  assert.equal(rootBody.approval.id, rootApproval.id);
  assert.ok(!rootBody.readiness.blockers.includes("story missing"));
});
