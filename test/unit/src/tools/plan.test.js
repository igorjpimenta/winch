// plan.test.js — plan.js: create a plan, append to it, disable and restore.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { makeHarness } from "./_harness.js";

let h;
beforeEach(() => { h = makeHarness("winch-plan-"); });
afterEach(() => h.teardown());

test("plan writes a whole demand into records and wires dependencies", async () => {
  const res = await h.call("backlog_plan", {
    epic: { title: "Ship a slugifier", description: "one demand", acceptance: "CLI works", priority: 90 },
    stories: [{
      title: "Slugify",
      acceptance: "accent + punctuation handled",
      tasks: [
        { title: "Build", description: "stdlib only, CLI", tags: ["build"] },
        { title: "Test", description: "edge cases", tags: ["verify"], dependsOn: ["s0t0"] },
      ],
    }],
  });
  assert.equal(res.details.status, "ok");
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.stories.length, 1);
  assert.equal(body.dependencies, 1);
  const [build, verify] = body.stories[0].tasks;
  assert.equal(h.store.epic.get(body.epic.id).status, "backlog");
  assert.equal(h.store.story.get(body.stories[0].id).status, "backlog");
  assert.equal(h.store.task.get(build.id).status, "backlog");
  assert.equal(h.store.task.get(build.id).description, "stdlib only, CLI");
  assert.deepEqual(h.store.task.get(build.id).tags, ["build"]);
  const got = JSON.parse((await h.call("backlog_get", { id: verify.id })).content[0].text);
  assert.equal(got.dependencies[0].id, build.id);
  assert.equal(got.readiness.ready, false);
});

test("plan records who created the epic, and append reopens a closed one", async () => {
  const res = await h.call("backlog_plan", {
    epic: { title: "Owned" },
    stories: [{ title: "S", tasks: [{ title: "t" }] }],
  });
  const body = JSON.parse(res.content[0].text);
  assert.equal(h.store.epic.get(body.epic.id).created_by, "atlas");
  h.store.epic.update(body.epic.id, { status: "done" });
  await h.call("backlog_append", { epicId: body.epic.id, stories: [{ title: "late", tasks: [{ title: "fix" }] }] });
  assert.equal(h.store.epic.get(body.epic.id).status, "in_progress");
});

test("story capabilities default onto its tasks and are reported back", async () => {
  const res = await h.call("backlog_plan", {
    epic: { title: "Worktree work" },
    stories: [{
      title: "Edit the repo",
      capabilities: ["workspace"],
      tasks: [{ title: "first" }, { title: "second", capabilities: [] }],
    }],
  });
  assert.equal(res.details.status, "ok");
  const body = JSON.parse(res.content[0].text);
  const [first, second] = body.stories[0].tasks;
  assert.deepEqual(first.capabilities, ["workspace"]);
  assert.deepEqual(second.capabilities, [], "an explicit empty list overrides the story default");
  assert.deepEqual(h.store.task.get(first.id).capabilities_declared, ["workspace"]);
  assert.deepEqual(h.store.story.get(body.stories[0].id).capabilities_declared, ["workspace"]);
});

test("a declaration the deployment cannot serve warns instead of failing the plan", async () => {
  h.store.capability.set("repo", { enabled: false });
  const res = await h.call("backlog_plan", {
    epic: { title: "Needs a worktree" },
    stories: [{ title: "S", tasks: [{ title: "edit", capabilities: ["repo"] }] }],
  });
  assert.equal(res.details.status, "ok");
  const body = JSON.parse(res.content[0].text);
  const warnings = body.warnings ?? [body.warning];
  assert.ok(warnings.some((w) => w.code === "capability_unmet" && w.capabilities.includes("repo")));
});

test("an unknown capability rejects the plan before anything is written", async () => {
  const before = h.store.db.prepare("SELECT COUNT(*) AS n FROM items").get().n;
  const res = await h.call("backlog_plan", {
    epic: { title: "nope" },
    stories: [{ title: "S", tasks: [{ title: "t", capabilities: ["git-magic"] }] }],
  });
  assert.equal(res.details.reason, "rejected");
  assert.match(res.content[0].text, /unknown capability: git-magic/);
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM items").get().n, before);
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM item_capabilities").get().n, 0);
});

test("an appended task inherits its story's declarations", async () => {
  const planned = await h.call("backlog_plan", {
    epic: { title: "E" },
    stories: [{ title: "S", capabilities: ["workspace"], tasks: [{ title: "t" }] }],
  });
  const { stories } = JSON.parse(planned.content[0].text);
  const res = await h.call("backlog_append", { storyId: stories[0].id, tasks: [{ title: "late" }] });
  const body = JSON.parse(res.content[0].text);
  assert.deepEqual(body.tasks[0].capabilities, ["workspace"]);
});

test("plan rejects a bad plan without leaving partial records", async () => {
  const before = h.store.db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind='epic'").get().n;
  const dup = await h.call("backlog_plan", {
    epic: { title: "E" },
    stories: [{ title: "S", tasks: [{ title: "a", key: "k" }, { title: "b", key: "k" }] }],
  });
  assert.equal(dup.details.status, "rejected");
  const forward = await h.call("backlog_plan", {
    epic: { title: "E" },
    stories: [{ title: "S", tasks: [{ title: "a", dependsOn: ["s0t1"] }, { title: "b" }] }],
  });
  assert.equal(forward.details.status, "rejected");
  const unknown = await h.call("backlog_plan", {
    epic: { title: "E" },
    stories: [{ title: "S", tasks: [{ title: "a", dependsOn: ["nope"] }] }],
  });
  assert.equal(unknown.details.status, "rejected");
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind='epic'").get().n, before);
});

test("append adds tasks to a story, unassigned, with an appended row", async () => {
  const { story } = h.seedReadyTask();
  const res = await h.call("backlog_append", {
    storyId: story.id,
    tasks: [
      { title: "Handle CRLF input", description: "found while testing", tags: ["build"] },
      { title: "Add regression test", dependsOn: ["a0"] },
    ],
  }, { harness: "test", agent: "tester", session: "s-append" });
  assert.equal(res.details.status, "ok");
  const body = JSON.parse(res.content[0].text);
  const [first, second] = body.tasks;
  assert.equal(h.store.task.get(first.id).assigned, null);
  const appended = h.store.db.prepare("SELECT * FROM item_events WHERE item_id=? AND kind='task.appended'").all(first.id);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].actor, "test:tester");
  assert.equal(h.store.task.get(second.id).status, "backlog");
});

test("append adds a story to an epic and rejects unknown references atomically", async () => {
  const epic = h.store.epic.create({ title: "E-append", status: "in_progress" });
  const res = await h.call("backlog_append", {
    epicId: epic.id,
    stories: [{ title: "Late story", acceptance: "AC-late", tasks: [{ title: "work", description: "do it" }] }],
  });
  assert.equal(res.details.status, "ok");
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.stories.length, 1);
  assert.equal(h.store.story.get(body.stories[0].id).assigned, null);
  const before = h.store.db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind='task'").get().n;
  const bad = await h.call("backlog_append", { epicId: epic.id, stories: [{ title: "X", tasks: [{ title: "y", dependsOn: ["nope"] }] }] });
  assert.equal(bad.details.reason, "error");
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind='task'").get().n, before);
  const missingEpic = await h.call("backlog_append", { epicId: "EPIC-nope", stories: [{ title: "X", tasks: [{ title: "y" }] }] });
  assert.equal(missingEpic.details.reason, "not_found");
});

test("drop disables unclaimed work and leaves a dropped row", async () => {
  const { story, task } = h.seedReadyTask();
  const res = await h.call("backlog_drop", { id: task.id, reason: "duplicate" });
  assert.equal(res.details.status, "ok");
  assert.equal(h.store.item.get(task.id, { includeDeleted: true }).status, "cancelled");
  const ev = h.store.db.prepare("SELECT * FROM item_events WHERE item_id=? AND kind='task.dropped'").all(task.id);
  assert.equal(ev.length, 1);
  assert.match(ev[0].note, /duplicate/);
  assert.ok(h.store.story.get(story.id));
});

test("drop refuses claimed work and keeps it untouched", async () => {
  const { task } = h.seedReadyTask({ assigned: "atlas", taskStatus: "in_progress" });
  const refused = await h.call("backlog_drop", { id: task.id });
  assert.equal(refused.details.reason, "not_droppable");
  assert.equal(h.store.task.get(task.id).status, "in_progress");
});

test("drop ignores a consumed approval carrier descendant under the target", async () => {
  const { task } = h.seedReadyTask();
  const approval = h.store.approval.createPending({
    toolName: "backlog_drop",
    args: { id: task.id, reason: "cleanup" },
    origin: { harness: "test", agent: "atlas", session: "sess-atlas" },
    targetItemId: task.id,
    serverId: "SRV-1",
    at: 1000,
  });
  const decided = h.store.approval.decide({ approvalId: approval.id, decision: "approved", decider: "operator", at: 2000 });
  assert.equal(decided.approval.status, "approved");
  assert.equal(h.store.task.get(task.id).status, "blocked");
  const consumed = h.store.approval.consume({ approvalId: approval.id, at: 3000 });
  assert.equal(consumed.ok, true);
  assert.equal(h.store.task.get(approval.hitlItemId).status, "done");
  assert.equal(h.store.task.get(task.id).status, "ready");

  const res = await h.call("backlog_drop", { id: task.id, reason: "approved" });
  assert.equal(res.details.status, "ok");
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.dropped.id, task.id);
  assert.equal(h.store.item.get(task.id, { includeDeleted: true }).status, "cancelled");
});

test("drop cascades to a story's tasks and restore brings them back", async () => {
  const { story, task } = h.seedReadyTask();
  const second = h.store.task.create({ storyId: story.id, title: "dep", status: "ready", executionKind: "manual", assigned: "atlas", assigneeHarness: "test" });
  const { addDep } = await import("../../../../src/store/deps/policy.js");
  assert.ok(addDep(h.store, second.id, task.id).ok);
  assert.equal((await h.call("backlog_drop", { id: story.id })).details.status, "ok");
  assert.equal(h.store.item.get(story.id, { includeDeleted: true }).status, "cancelled");
  assert.equal(h.store.item.get(task.id, { includeDeleted: true }).status, "cancelled");
  assert.equal(h.store.dep.listOutgoing(second.id).length, 1);
  const restored = await h.call("backlog_restore", { id: story.id });
  assert.equal(restored.details.status, "ok");
  assert.equal(h.store.story.get(story.id).status, "in_progress");
  assert.equal(h.store.task.get(task.id).status, "ready");
  assert.equal(h.store.task.get(second.id).status, "ready");
  assert.equal((await h.call("backlog_restore", { id: story.id })).details.reason, "not_dropped");
});

test("drop of an unknown id and restore of a live item are refused", async () => {
  const { task } = h.seedReadyTask();
  assert.equal((await h.call("backlog_drop", { id: "TASK-nope" })).details.reason, "not_found");
  assert.equal((await h.call("backlog_restore", { id: task.id })).details.reason, "not_dropped");
});

test("story-only append reopens the parent epic", async () => {
  const res = await h.call("backlog_plan", {
    epic: { title: "Closed epic" },
    stories: [{ title: "Closed story", tasks: [{ title: "done task" }] }],
  });
  const body = JSON.parse(res.content[0].text);
  const epicId = body.epic.id;
  const storyId = body.stories[0].id;
  h.store.epic.update(epicId, { status: "done" });
  h.store.story.update(storyId, { status: "done" });

  const appended = await h.call("backlog_append", {
    storyId,
    tasks: [{ title: "review fix" }],
  });
  assert.equal(appended.details.status, "ok");
  assert.equal(h.store.epic.get(epicId).status, "in_progress");
  assert.equal(h.store.story.get(storyId).status, "backlog");
});

test("append rejects a story that belongs to a different epic", async () => {
  const first = await h.call("backlog_plan", { epic: { title: "E1" }, stories: [{ title: "S1", tasks: [{ title: "t1" }] }] });
  const second = await h.call("backlog_plan", { epic: { title: "E2" }, stories: [{ title: "S2", tasks: [{ title: "t2" }] }] });
  const firstBody = JSON.parse(first.content[0].text);
  const secondBody = JSON.parse(second.content[0].text);
  const res = await h.call("backlog_append", {
    epicId: firstBody.epic.id,
    storyId: secondBody.stories[0].id,
    tasks: [{ title: "wrong home" }],
  });
  assert.equal(res.details.reason, "rejected");
});

test("plan warns no_route when no dispatch subscription is registered", async () => {
  const res = await h.call("backlog_plan", { epic: { title: "E" }, stories: [{ title: "S", tasks: [{ title: "t" }] }] });
  assert.equal(res.details.status, "ok");
  assert.equal(res.details.warning.code, "no_route");
  assert.equal(res.details.warning.harness, null);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.warning.code, "no_route");
  assert.equal(h.store.epic.get(body.epic.id).status, "backlog");
});

test("plan stays silent once any dispatch subscription exists", async () => {
  h.store.webhook.upsert({
    topic: "dispatch", id: "e1", harness: "opencode", executorId: "e1",
    url: "http://127.0.0.1:1/wake", bearer: "b",
  });
  const res = await h.call("backlog_plan", { epic: { title: "E" }, stories: [{ title: "S", tasks: [{ title: "t" }] }] });
  assert.equal(res.details.status, "ok");
  assert.equal(res.details.warning, undefined);
  assert.equal(JSON.parse(res.content[0].text).warning, undefined);
});
