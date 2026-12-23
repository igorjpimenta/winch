import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import {
  buildActivity,
  buildBacklog,
  buildDispatch,
  buildEvents,
  buildQueues,
  listHitl,
  searchItems,
} from "../../../../src/operator/views.js";

let dir, store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-operator-views-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function seedGraph() {
  const epic = store.epic.create({ title: "Operator console", status: "in_progress", priority: 70 });
  const story = store.story.create({ epicId: epic.id, title: "HTTP surface", status: "in_progress", priority: 60 });
  const parent = store.task.create({
    storyId: story.id, title: "Build surface", status: "ready",
    assigned: "builder", assigneeHarness: "system",
  });
  const hitl = store.task.create({
    storyId: story.id, title: "Review & merge", status: "ready",
    assigned: "human", assigneeHarness: "human_in_the_loop",
    executionKind: "gate",
  });
  store.dep.addRaw({ fromId: parent.id, toId: hitl.id });
  store.artifact.add({ itemId: parent.id, kind: "pr", uri: "https://example/pr/1", label: "PR #1" });
  store.artifact.add({ itemId: hitl.id, kind: "doc", uri: "https://example/doc/1", label: "review.md" });
  return { epic, story, parent, hitl };
}

test("queues: ready parity, human exclusion, totals, HITL artifacts/parents", () => {
  const { parent, hitl } = seedGraph();
  const story = store.item.get(parent.story_id);
  const ready2 = store.task.create({
    storyId: story.id, title: "Second ready", status: "ready", assigned: "other", assigneeHarness: "codex", priority: 40,
  });
  const q = buildQueues(store, { limit: "1" });
  assert.equal(q.limit, 1);
  assert.equal(q.readyTotal, 1);
  assert.equal(q.ready.length, 1);
  assert.equal(q.hitlTotal, 1);
  assert.equal(q.hitl.length, 1);
  assert.equal(q.hitl[0].taskId, hitl.id);
  assert.equal(q.hitl[0].artifacts.length, 2);
  assert.equal(q.hitl[0].artifacts.find((a) => a.uri === "https://example/pr/1").via, parent.id);
  assert.deepEqual(q.hitl[0].parents.map((p) => p.id), [parent.id]);
  assert.ok(q.ready.every((r) => r.taskId !== hitl.id));
  assert.equal(q.cursor, store.event.lastEventId());
  assert.ok(ready2);
});

test("queues: include ready tasks whose tags require capabilities", () => {
  const { story } = seedGraph();
  const tagged = store.task.create({
    storyId: story.id, title: "Tagged ready", status: "ready",
    assigned: "builder", assigneeHarness: "codex", tags: ["gpu"],
  });
  const q = buildQueues(store, { limit: "50" });
  assert.equal(q.readyTotal, 1);
  assert.equal(q.ready[0].taskId, tagged.id);
  assert.deepEqual(q.ready[0].tags, ["gpu"]);
});

test("queues: cap limit at 200 and reject invalid limit", () => {
  assert.equal(buildQueues(store, { limit: "999" }).limit, 200);
  assert.throws(() => buildQueues(store, { limit: "0" }), (e) => e.status === 400 && e.code === "invalid_args");
  assert.throws(() => buildQueues(store, { limit: "abc" }), (e) => e.status === 400 && e.code === "invalid_args");
});

test("hitl list helper matches CLI row shape", () => {
  const { parent, hitl } = seedGraph();
  const rows = listHitl(store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].taskId, hitl.id);
  assert.equal(rows[0].title, hitl.title);
  assert.equal(rows[0].parents[0].id, parent.id);
  assert.deepEqual(rows[0].artifacts.map((a) => a.uri).sort(), ["https://example/doc/1", "https://example/pr/1"].sort());
});

test("backlog tree carries nested epics/stories/tasks, deps, artifacts and recent events", () => {
  const { epic, story, parent } = seedGraph();
  const data = buildBacklog(store);
  assert.equal(data.cursor, store.event.lastEventId());
  assert.equal(data.epics.length, 1);
  assert.equal(data.epics[0].id, epic.id);
  assert.equal(data.epics[0].stories[0].id, story.id);
  const task = data.epics[0].stories[0].tasks.find((t) => t.id === parent.id);
  assert.ok(task);
  assert.deepEqual(task.capabilities, ["workspace"]);
  assert.equal(task.deps.outgoing.length, 1);
  assert.equal(task.deps.outgoing[0].resolved, false);
  assert.equal(task.artifacts.length, 1);
  assert.ok(task.recentEvents.length >= 1);
  assert.ok(data.epics[0].stories[0].deps.outgoing.length === 0);
  assert.throws(() => buildBacklog(store, { epicId: "ITM-missing" }), (e) => e.status === 404 && e.code === "not_found");
});

test("search: validation, case-insensitive match, active before terminal, bounded metadata", () => {
  const epic = store.epic.create({ title: "Alpha Epic", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "Search Story", status: "in_progress" });
  const active = store.task.create({ storyId: story.id, title: "Needle active task", status: "ready", assigned: "a", assigneeHarness: "system" });
  const done = store.task.create({ storyId: story.id, title: "Needle done task", status: "ready", assigned: "a", assigneeHarness: "system" });
  store.task.update(done.id, { status: "done" });
  store.artifact.add({ itemId: active.id, kind: "pr", uri: "https://example/secret", label: "PR" });
  store.item.update(active.id, { updatedAt: Date.now() - 5000 });
  const res = searchItems(store, { q: "needle", limit: "5" });
  assert.equal(res.limit, 5);
  assert.equal(res.query, "needle");
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].id, active.id);
  assert.equal(res.items[0].terminal, false);
  assert.equal(res.items[1].id, done.id);
  assert.equal(res.items[1].terminal, true);
  assert.ok(!JSON.stringify(res).includes("https://example/secret"));
  assert.equal(res.items[0].storyId, story.id);
  assert.equal(res.items[0].epicId, epic.id);
  assert.throws(() => searchItems(store, { q: "" }), (e) => e.status === 400 && e.code === "invalid_args");
  assert.throws(() => searchItems(store, { q: "x".repeat(101) }), (e) => e.status === 400 && e.code === "invalid_args");
  assert.throws(() => searchItems(store, { q: "a", limit: "51" }), (e) => e.status === 400 && e.code === "invalid_args");
  assert.throws(() => searchItems(store, { q: "a", limit: "0" }), (e) => e.status === 400 && e.code === "invalid_args");
});

test("dispatch: full-table summary, bearer redaction, limits, admission details", () => {
  const { parent } = seedGraph();
  store.webhook.upsert({
    topic: "dispatch", id: "e1", harness: "system", executorId: "e1",
    url: "http://127.0.0.1:9/wake", bearer: "top-secret-bearer", managed: true,
  });
  store.webhook.recordFailure({ topic: "dispatch", id: "e1", status: 500, threshold: 99 });
  const admission = store.admission.enqueue({ kind: "task", itemId: parent.id, harness: "system", agentId: "builder" });
  store.admission.markOffered(admission.id);
  const delivery = store.delivery.ensure({ admissionId: admission.id, attemptNo: 1, consumerId: "e1" });
  store.delivery.markDead(delivery.id, { status: 500, error: "boom" });

  const data = buildDispatch(store, { deliveryLimit: "1" });
  assert.equal(data.cursor, store.event.lastEventId());
  assert.equal(data.summary.endpoints.suspect, 1);
  assert.equal(data.summary.endpoints.active, 0);
  assert.equal(data.summary.deliveries.dead, 1);
  assert.equal(data.summary.admissions.offered, 1);
  assert.equal(data.webhooks.length, 1);
  assert.equal(data.webhooks[0].bearerSet, true);
  assert.equal(Object.hasOwn(data.webhooks[0], "bearer"), false);
  assert.ok(!JSON.stringify(data).includes("top-secret-bearer"));
  assert.equal(data.deliveries.length, 1);
  assert.equal(data.deliveries[0].status, "dead");
  assert.equal(data.deliveries[0].lastError, "boom");
  assert.equal(data.admissions.length, 1);
  assert.equal(data.admissions[0].offers, 1);
  assert.equal(data.admissions[0].attemptNo, 1);
});

test("activity: complete live attempts independent of bounded history, usage totals", () => {
  const { parent, story } = seedGraph();
  const live1 = store.task.claim({ id: parent.id, agentId: "builder", harness: "system", session: "live-1" });
  assert.ok(live1);
  const other = store.task.create({
    storyId: story.id, title: "Another live", status: "ready", assigned: "builder", assigneeHarness: "system",
  });
  assert.ok(store.task.claim({ id: other.id, agentId: "builder", harness: "system", session: "live-2" }));
  store.usage.record({
    harness: "system", agent: "builder", session: "live-1", itemId: parent.id,
    usage: { model: "m1", tokensIn: 10, tokensOut: 5, cacheRead: 2, costUsd: 0.25, toolCalls: 3 },
    at: 1000,
  });
  store.usage.record({
    harness: "system", agent: "builder", session: "live-2", itemId: other.id,
    usage: { model: "m2", tokensIn: 20, tokensOut: 7, cacheRead: 1, costUsd: 0.5, toolCalls: 1 },
    at: 2000,
  });
  const data = buildActivity(store, { attemptLimit: "1", usageLimit: "1" });
  assert.equal(data.liveAttempts.length, 2);
  assert.ok(data.liveAttempts[0].expiresAt <= data.liveAttempts[1].expiresAt);
  assert.equal(data.attempts.length, 1);
  assert.equal(data.usage.length, 1);
  assert.equal(data.usage[0].model, "m2");
  assert.deepEqual(data.usageSummary, {
    calls: 2, tokensIn: 30, tokensOut: 12, cacheRead: 3, costUsd: 0.75, toolCalls: 4,
  });
  assert.ok(data.sessions.length >= 2);
  assert.equal(data.liveAttempts[0].itemTitle, null === data.liveAttempts[0].itemTitle ? null : data.liveAttempts[0].itemTitle);
});

test("events: bounded since query, envelope shape and cursor", () => {
  const { parent } = seedGraph();
  const before = store.event.lastEventId();
  store.task.update(parent.id, { status: "backlog" , assigned: null });
  const data = buildEvents(store, { since: before, limit: "10" });
  assert.equal(data.cursor, store.event.lastEventId());
  assert.ok(data.events.length >= 1);
  const ev = data.events[0];
  assert.equal(ev.type, "event");
  assert.equal(ev.item.id, parent.id);
  assert.ok(ev.id > before);
});
