// index.test.js — index.js: assembly, identity refusal, dispatch and config.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, ATLAS, WORKER } from "./_harness.js";
import { observe, tick } from "../../../../src/dispatch/core.js";

let h;
beforeEach(() => { h = makeHarness("winch-index-"); });
afterEach(() => h.teardown());

test("createToolHandlers exposes the same surface the definitions declare", () => {
  assert.equal(h.TOOL_DEFS.length, 22);
  for (const def of h.TOOL_DEFS) {
    const handler = h.call(def.name, {}, ATLAS);
    assert.ok(handler instanceof Promise, `${def.name} did not dispatch`);
  }
});

test("every advertised tool has a handler and unknown names are refused", async () => {
  for (const def of h.TOOL_DEFS) {
    const res = await h.call(def.name, {});
    assert.notEqual(res.details.reason, "unknown_tool", `${def.name} has no handler`);
  }
  assert.equal((await h.call("backlog_bogus", {})).details.reason, "unknown_tool");
});

test("a malformed identity is refused before any handler runs", async () => {
  await assert.rejects(
    () => h.handle("backlog_claim", {}, { harness: "test", agent: "unknown", session: "s-1" }),
    /refused caller identity for backlog_claim.*agent/
  );
  await assert.rejects(
    () => h.handle("backlog_claim", {}, { harness: "test", agent: "builder", session: "instance:999" }),
    /bad layers: session/
  );
  const good = await h.call("backlog_claim", {}, ATLAS);
  assert.equal(good.details.status, "empty");
});

test("per-call meta config reaches the handler without touching the store config", async () => {
  const { task } = h.seedReadyTask();
  const res = await h.handle(
    "backlog_update",
    { taskId: task.id, progressSummary: "x".repeat(50) },
    { harness: "test", agent: "atlas", session: "s-meta" },
    { winch: { config: { noteProgressLimit: 10 } } }
  );
  assert.equal(res.details.reason, "not_claimed");
  const claimed = await h.call("backlog_claim", { taskId: task.id });
  assert.equal(claimed.details.status, "ok");
  const updated = await h.handle(
    "backlog_update",
    { taskId: task.id, progressSummary: "y".repeat(50) },
    { harness: "test", agent: "atlas", session: "s-meta" },
    { winch: { config: { noteProgressLimit: 10 } } }
  );
  assert.equal(updated.details.status, "ok");
  const ev = h.store.db.prepare("SELECT note FROM item_events WHERE item_id=? AND note LIKE 'progress:%'").get(task.id);
  assert.equal(ev.note.length, "progress: ".length + 11);
});

test("backlog_accept_wake takes the planner lease once and fences the stale epoch", async () => {
  const epic = h.store.epic.create({ title: "E", status: "done", createdBy: "atlas" });
  observe(h.store, {
    type: "event", kind: "epic.completed", id: 2001, epicCreatedBy: "atlas",
    item: { id: epic.id, kind: "epic", status: "done" },
  });
  const [offer] = tick(h.store, { reachable: ["test"] });
  const identity = { ...ATLAS, consumer: "c1" };
  const first = await h.call("backlog_accept_wake", {
    admissionId: offer.id, attemptNo: offer.attempt_no, leaseEpoch: 0,
  }, identity);
  assert.equal(first.details.status, "ok");
  assert.equal(first.details.leaseEpoch, 1);
  const stale = await h.call("backlog_accept_wake", {
    admissionId: offer.id, attemptNo: offer.attempt_no, leaseEpoch: 0,
  }, identity);
  assert.equal(stale.details.reason, "stale_lease");
});

// Cross-tool integration: the paths that only work when the modules agree.

test("a claim carries the store-only handoff: acceptance, artifacts, receiver prompt", async () => {
  const { story, task } = h.seedReadyTask();
  h.store.db.prepare("INSERT INTO item_events(item_id,from_status,to_status,actor,note,created_at) VALUES(?,?,?,?,?,?)")
    .run(task.id, "ready", "ready", "atlas", "artifact: https://example.test/upstream", Date.now());
  const res = await h.call("backlog_claim", { taskId: task.id });
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.handoff.acceptance_criteria, "AC-1");
  assert.deepEqual(body.handoff.artifacts, ["https://example.test/upstream"]);
  assert.match(body.handoff.receiverPrompt, /## Acceptance\nAC-1/);
  assert.ok(story.id);
});

test("an artifact added mid-flight reaches the next claim on the story", async () => {
  const { story, task } = h.seedReadyTask();
  const next = h.store.task.create({ storyId: story.id, title: "next", status: "ready", executionKind: "manual", assigned: "atlas", assigneeHarness: "test" });
  await h.call("backlog_claim", { taskId: task.id });
  await h.call("backlog_update", { taskId: task.id, addArtifact: "https://example.test/mid" });
  await h.call("backlog_done", { taskId: task.id, resultSummary: "done" });
  const claimed = await h.call("backlog_claim", { taskId: next.id });
  const body = JSON.parse(claimed.content[0].text);
  assert.ok(body.handoff.artifacts.includes("https://example.test/mid"));
});

test("plan → claim → done makes the dependent task claimable by its own worker", async () => {
  const planned = await h.call("backlog_plan", {
    epic: { title: "E2E", acceptance: "works" },
    stories: [{
      title: "S",
      acceptance: "AC",
      tasks: [
        { title: "build", description: "build it", tags: ["build"] },
        { title: "verify", description: "check it", tags: ["verify"], dependsOn: ["s0t0"] },
      ],
    }],
  });
  const body = JSON.parse(planned.content[0].text);
  const [build, verify] = body.stories[0].tasks;
  await h.call("backlog_assign", { id: body.stories[0].id, agent: "worker" });
  await h.call("backlog_assign", { id: build.id, agent: "worker" });
  await h.call("backlog_assign", { id: verify.id, agent: "worker" });
  const beforeVerify = await h.call("backlog_claim", { taskId: verify.id }, WORKER);
  assert.equal(beforeVerify.details.reason, "not_ready");
  const built = await h.call("backlog_claim", { taskId: build.id, capabilities: ["build"] }, WORKER);
  assert.equal(built.details.status, "ok");
  await h.call("backlog_done", { taskId: build.id, resultSummary: "built" }, WORKER);
  const verified = await h.call("backlog_claim", { taskId: verify.id, capabilities: ["verify"] }, WORKER);
  assert.equal(verified.details.status, "ok");
});

test("a ready-queue claim never takes a task assigned to someone else", async () => {
  const mine = h.seedReadyTask({ assigned: "atlas", assigneeHarness: "test" });
  const theirs = h.seedReadyTask({ assigned: "worker", assigneeHarness: "test" });
  const claimed = await h.call("backlog_claim", {});
  assert.equal(claimed.details.taskId, mine.task.id);
  const second = await h.call("backlog_claim", {});
  assert.equal(second.details.status, "empty");
  assert.equal(h.store.task.get(theirs.task.id).assigned, "worker");
});

test("a task read by the assignee shows the same brief the claim would hand off", async () => {
  const { task } = h.seedReadyTask({ assigned: "atlas", assigneeHarness: "test" });
  const read = JSON.parse((await h.call("backlog_get", { id: task.id })).content[0].text);
  const claimed = JSON.parse((await h.call("backlog_claim", { taskId: task.id })).content[0].text);
  assert.equal(read.brief, claimed.handoff.receiverPrompt);
});
