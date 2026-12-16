import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStore, eventsFor } from "./_helpers.js";

test("story.create requires an epic parent and emits no event", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });

  assert.throws(() => store.story.create({ epicId: "ITM-missing", title: "S" }), /epic not found: ITM-missing/);

  const story = store.story.create({ epicId: epic.id, title: "S", id: "ITM-s1" });
  assert.equal(story.id, "ITM-s1");
  assert.equal(story.kind, "story");
  assert.equal(story.parent_id, epic.id);
  assert.equal(story.epic_id, epic.id);
  assert.equal(story.status, "backlog");
  assert.equal(story.assigned, null);
  assert.equal(story.assignee_agent, null);
  assert.equal(story.assignee_harness, null);
  assert.deepEqual(eventsFor(store, story.id), []);

  assert.throws(() => store.story.create({ epicId: story.id, title: "nested" }), new RegExp(`epic not found: ${story.id}`));
});

test("story.create persists fields and moves an assigned backlog story to ready", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({
    epicId: epic.id,
    title: "S",
    description: "D",
    acceptance: "A",
    status: "backlog",
    size: "m",
    priority: 60,
    assigned: "bob",
    assigneeHarness: "test",
    tags: ["b", "a"],
  });

  assert.equal(story.status, "ready");
  assert.equal(story.assigned, "bob");
  assert.equal(story.assignee_agent, "bob");
  assert.equal(story.assignee_harness, "test");
  assert.equal(story.description, "D");
  assert.equal(story.acceptance, "A");
  assert.equal(story.size, "m");
  assert.equal(story.priority, 60);
  assert.deepEqual(story.tags, ["a", "b"]);
  assert.deepEqual(eventsFor(store, story.id), []);
});

test("story.create rejects incomplete assignments and drops a harness when unassigned", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });

  assert.throws(
    () => store.story.create({ epicId: epic.id, title: "bad", assigned: "bob" }),
    /assignment is a pair/,
  );
  assert.throws(
    () => store.story.create({ epicId: epic.id, title: "ready", status: "ready" }),
    /ready item requires an assignment/,
  );
  const unassigned = store.story.create({
    epicId: epic.id, title: "none", assigned: null, assigneeHarness: "test",
  });
  assert.equal(unassigned.assigned, null);
  assert.equal(unassigned.assignee_agent, null);
  assert.equal(unassigned.assignee_harness, null);
});

test("story.get returns only stories", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S" });

  assert.equal(store.story.get(story.id).id, story.id);
  assert.equal(store.story.get(epic.id), null);
  assert.equal(store.story.get("ITM-missing"), null);
});

test("story.list filters by epic, status, and assignment", (t) => {
  const store = makeStore(t);
  const e1 = store.epic.create({ title: "E1" });
  const e2 = store.epic.create({ title: "E2" });
  const a = store.story.create({ epicId: e1.id, title: "A", status: "in_progress", assigned: "ann", assigneeHarness: "h1" });
  const b = store.story.create({ epicId: e1.id, title: "B", status: "backlog" });
  const c = store.story.create({ epicId: e2.id, title: "C", status: "in_progress", assigned: "ann", assigneeHarness: "h2" });
  const d = store.story.create({ epicId: e2.id, title: "D", status: "ready", assigned: "bob", assigneeHarness: "h1" });
  const ids = (...rows) => rows.map((r) => r.id).sort();

  assert.deepEqual(store.story.list().map((s) => s.id).sort(), ids(a, b, c, d));
  assert.deepEqual(store.story.list({ epicId: e1.id }).map((s) => s.id).sort(), ids(a, b));
  assert.deepEqual(store.story.list({ status: "in_progress" }).map((s) => s.id).sort(), ids(a, c));
  assert.deepEqual(store.story.list({ assigned: "ann" }).map((s) => s.id).sort(), ids(a, c));
  assert.deepEqual(store.story.list({ assignedHarness: "h1" }).map((s) => s.id).sort(), ids(a, d));
  assert.deepEqual(store.story.list({ epicId: e2.id, assignedHarness: "h2" }).map((s) => s.id), [c.id]);
});

test("story.update maps assignment fields and clears readiness when unassigned", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", assigned: "ann", assigneeHarness: "h1" });

  const reassigned = store.story.update(story.id, { assigned: "bob", title: "S2" });
  assert.equal(reassigned.title, "S2");
  assert.equal(reassigned.assigned, "bob");
  assert.equal(reassigned.assignee_agent, "bob");
  assert.equal(reassigned.assignee_harness, "h1");
  assert.equal(reassigned.status, "ready");

  const switched = store.story.update(story.id, { assignee_harness: "h2" });
  assert.equal(switched.assignee_harness, "h2");
  assert.equal(switched.assignee_agent, "bob");

  const cleared = store.story.update(story.id, { assigned: null });
  assert.equal(cleared.assigned, null);
  assert.equal(cleared.assignee_agent, null);
  assert.equal(cleared.assignee_harness, null);
  assert.equal(cleared.status, "backlog");

  assert.throws(() => store.story.update("ITM-missing", { title: "x" }), /story not found: ITM-missing/);
  assert.throws(() => store.story.update(epic.id, { title: "x" }), new RegExp(`story not found: ${epic.id}`));
});

test("story.delete removes only story rows and reports whether it deleted", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S" });

  assert.equal(store.story.delete(epic.id), false);
  assert.ok(store.epic.get(epic.id));
  assert.equal(store.story.delete(story.id), true);
  assert.equal(store.story.get(story.id), null);
  assert.equal(store.story.delete(story.id), false);
});
