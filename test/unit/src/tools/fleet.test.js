// fleet.test.js — fleet.js: read-only executors and known agents.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { makeHarness } from "./_harness.js";

let h;
beforeEach(() => { h = makeHarness("winch-fleet-"); });
afterEach(() => h.teardown());

function seedItem() {
  const epic = h.store.epic.create({ title: "E", status: "in_progress" });
  const story = h.store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  return { epic, story };
}

function addSession({ id, itemId, harness, agentId, external, kind = "claim", at = 1000 }) {
  h.store.db.prepare(`
    INSERT INTO work_sessions(id, item_id, harness, agent_id, external_session_id, kind, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, itemId, harness, agentId, external, kind, at);
}

test("fleet lists executors without credentials and merges known agents", async () => {
  const { story } = seedItem();
  const task = h.store.task.create({
    storyId: story.id, title: "T-fleet", status: "ready", executionKind: "manual",
    assigned: "builder", assigneeHarness: "opencode",
  });
  h.store.webhook.upsert({
    topic: "dispatch", id: "ex-open", harness: "opencode", executorId: "exec-1",
    instanceId: "inst-1", url: "http://127.0.0.1:1/wake-secret-path", bearer: "secret-bearer",
  });
  h.store.webhook.upsert({
    topic: "release", id: "rel-1", harness: "opencode", executorId: "rel-exec",
    url: "http://127.0.0.1:1/release", bearer: "release-bearer",
  });
  addSession({ id: "SES-1", itemId: task.id, harness: "opencode", agentId: "builder", external: "ext-1", at: 1000 });
  addSession({ id: "SES-2", itemId: task.id, harness: "opencode", agentId: "builder", external: "ext-2", at: 1500 });
  addSession({ id: "SES-SYS", itemId: task.id, harness: "system", agentId: "system", external: "system", kind: "system", at: 9000 });
  h.store.usage.record({
    harness: "opencode", agent: "builder", session: "ext-1", itemId: task.id,
    usage: { model: "old-model", tokensIn: 10 }, at: 2000,
  });
  h.store.usage.record({
    harness: "opencode", agent: "builder", session: "ext-1", itemId: task.id,
    usage: { model: "new-model", tokensIn: 20 }, at: 3000,
  });
  h.store.usage.record({
    harness: "openclaw", agent: "scout", session: "ext-9", itemId: task.id,
    usage: { model: "gpt-x", tokensIn: 5 }, at: 2500,
  });
  const task2 = h.store.task.create({
    storyId: story.id, title: "T-idle", status: "ready", executionKind: "manual",
    assigned: "planner", assigneeHarness: "openclaw",
  });

  const res = await h.call("backlog_fleet", {});
  assert.equal(res.details.status, "ok");
  assert.equal(res.details.executors, 1);
  assert.equal(res.details.agents, 3);
  const body = JSON.parse(res.content[0].text);

  assert.equal(body.executors.length, 1);
  const ex = body.executors[0];
  assert.equal(ex.id, "ex-open");
  assert.equal(ex.topic, "dispatch");
  assert.equal(ex.harness, "opencode");
  assert.equal(ex.executorId, "exec-1");
  assert.equal(ex.instanceId, "inst-1");
  assert.equal(ex.state, "active");
  assert.equal(ex.managed, true);
  assert.equal("url" in ex, false);
  assert.equal("bearer" in ex, false);
  assert.doesNotMatch(res.content[0].text, /secret|release-bearer|127\.0\.0\.1/);

  const byKey = new Map(body.agents.map((a) => [`${a.harness}:${a.agentId}`, a]));
  assert.deepEqual(
    body.agents.map((a) => `${a.harness}:${a.agentId}`),
    ["openclaw:planner", "openclaw:scout", "opencode:builder"],
  );
  const builder = byKey.get("opencode:builder");
  assert.equal(builder.sessions, 2);
  assert.equal(builder.lastSeenAt, 3000);
  assert.equal(builder.lastModel, "new-model");
  assert.equal(builder.assigned, 1);
  assert.equal(builder.claimed, 0);
  const scout = byKey.get("openclaw:scout");
  assert.equal(scout.sessions, 0);
  assert.equal(scout.lastSeenAt, 2500);
  assert.equal(scout.lastModel, "gpt-x");
  const planner = byKey.get("openclaw:planner");
  assert.equal(planner.sessions, 0);
  assert.equal(planner.assigned, 1);
  assert.equal(planner.claimed, 0);
  assert.equal(planner.lastSeenAt, null);
  assert.equal(byKey.has("system:system"), false);
  assert.ok(task2.id);
  assert.deepEqual(body.summary, { executors: 1, agents: 3 });
});

test("fleet counts claimed work and narrows both lists by harness", async () => {
  const { epic, story } = seedItem();
  const task = h.store.task.create({
    storyId: story.id, title: "T-claimed", status: "ready", executionKind: "manual",
    assigned: "builder", assigneeHarness: "opencode",
  });
  h.store.webhook.upsert({
    topic: "dispatch", id: "ex-open", harness: "opencode", executorId: "exec-1",
    url: "http://127.0.0.1:1/open", bearer: "b1",
  });
  h.store.webhook.upsert({
    topic: "dispatch", id: "ex-claw", harness: "openclaw", executorId: "exec-2",
    url: "http://127.0.0.1:1/claw", bearer: "b2",
  });
  const claimed = await h.call(
    "backlog_claim",
    { taskId: task.id },
    { harness: "opencode", agent: "builder", session: "sess-builder" },
  );
  assert.equal(claimed.details.status, "ok");

  const filtered = JSON.parse((await h.call("backlog_fleet", { harness: "openclaw" })).content[0].text);
  assert.deepEqual(filtered.executors.map((e) => e.harness), ["openclaw"]);
  assert.deepEqual(filtered.agents.map((a) => `${a.harness}:${a.agentId}`), []);
  assert.deepEqual(filtered.summary, { executors: 1, agents: 0 });

  const all = JSON.parse((await h.call("backlog_fleet", {})).content[0].text);
  const builder = all.agents.find((a) => a.agentId === "builder");
  assert.equal(builder.claimed, 1);
  assert.equal(builder.assigned, 1);
  assert.equal(all.executors.length, 2);
  assert.ok(epic.id);
});

test("fleet rejects a non-string or empty harness filter", async () => {
  assert.equal((await h.call("backlog_fleet", { harness: "" })).details.reason, "rejected");
  assert.equal((await h.call("backlog_fleet", { harness: 7 })).details.reason, "rejected");
});
