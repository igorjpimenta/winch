import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStore, eventsFor } from "./_helpers.js";

test("epic.create defaults to backlog, preserves supplied fields, and emits no event", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({
    title: "Ship",
    description: "D",
    acceptance: "A",
    ownerTeam: "core",
    priority: 70,
    createdBy: "atlas",
    id: "ITM-custom",
  });

  assert.equal(epic.id, "ITM-custom");
  assert.equal(epic.kind, "epic");
  assert.equal(epic.status, "backlog");
  assert.equal(epic.title, "Ship");
  assert.equal(epic.description, "D");
  assert.equal(epic.acceptance, "A");
  assert.equal(epic.owner_team, "core");
  assert.equal(epic.priority, 70);
  assert.equal(epic.created_by, "atlas");
  assert.deepEqual(eventsFor(store, epic.id), []);
});

test("epic.create honors an explicit status", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  assert.equal(epic.status, "in_progress");
});

test("epic.get returns only epics", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S" });

  assert.equal(store.epic.get(epic.id).id, epic.id);
  assert.equal(store.epic.get(story.id), null);
  assert.equal(store.epic.get("ITM-missing"), null);
});

test("epic.list filters by status and orders by priority descending then creation", (t) => {
  const store = makeStore(t);
  const low = store.epic.create({ title: "low", priority: 10, id: "ITM-low" });
  const highLater = store.epic.create({ title: "highLater", priority: 90, id: "ITM-high-later" });
  const highEarlier = store.epic.create({ title: "highEarlier", priority: 90, id: "ITM-high-earlier" });
  const done = store.epic.create({ title: "done", status: "done", priority: 100, id: "ITM-done" });
  store.story.create({ epicId: low.id, title: "S" });
  store.db.prepare("UPDATE items SET created_at=? WHERE id=?").run(3000, low.id);
  store.db.prepare("UPDATE items SET created_at=? WHERE id=?").run(2000, highLater.id);
  store.db.prepare("UPDATE items SET created_at=? WHERE id=?").run(1000, highEarlier.id);

  assert.deepEqual(store.epic.list().map((e) => e.id), [done.id, highEarlier.id, highLater.id, low.id]);
  assert.deepEqual(store.epic.list({ status: "done" }).map((e) => e.id), [done.id]);
  assert.deepEqual(store.epic.list({ status: "in_progress" }), []);
});

test("epic.update patches fields and rejects unknown or non-epic ids", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S" });

  const updated = store.epic.update(epic.id, {
    title: "E2",
    status: "in_progress",
    priority: 80,
    description: "D2",
  });
  assert.equal(updated.title, "E2");
  assert.equal(updated.status, "in_progress");
  assert.equal(updated.priority, 80);
  assert.equal(updated.description, "D2");
  assert.throws(() => store.epic.update("ITM-missing", { title: "x" }), /epic not found: ITM-missing/);
  assert.throws(() => store.epic.update(story.id, { title: "x" }), new RegExp(`epic not found: ${story.id}`));
});

test("epic.delete removes only epic rows and reports whether it deleted", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S" });

  assert.equal(store.epic.delete(story.id), false);
  assert.ok(store.story.get(story.id));
  assert.equal(store.epic.delete(epic.id), true);
  assert.equal(store.epic.get(epic.id), null);
  assert.equal(store.epic.delete(epic.id), false);
});
