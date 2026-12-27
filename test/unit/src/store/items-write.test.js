// Mirror for items-write.js: the create/update write path behind items.js,
// including the assignment-pair rule, birth assignment and drop/restore.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";

let dir, store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-items-write-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  store.capability.set("workspace", { enabled: false });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function hierarchy() {
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S" });
  return { epic, story };
}

test("create validates kinds, parents and assignment pairs", () => {
  hierarchy();
  assert.throws(() => store.item.create({ kind: "nope", title: "x" }), /invalid item kind/);
  assert.throws(
    () => store.item.create({ kind: "task", title: "x" }),
    /requires a parentId/,
  );
  assert.throws(
    () => store.item.create({ kind: "task", parentId: "missing", title: "x" }),
    /parent not found/,
  );
  assert.throws(
    () => store.item.create({ kind: "task", parentId: "p", title: "x", assigned: "agent-a" }),
    /assignment is a pair/,
  );
  assert.throws(
    () => store.item.create({ kind: "task", parentId: "p", title: "x", status: "ready" }),
    /ready item requires an assignment/,
  );
});

test("create emits the created event and persists tags and capabilities", () => {
  const { story } = hierarchy();
  const task = store.task.create({
    storyId: story.id, title: "T", tags: ["alpha"], capabilities: ["workspace"],
    state: { k: 1 },
  });
  assert.equal(task.status, "backlog");
  assert.deepEqual(task.tags, ["alpha"]);
  const event = store.db.prepare("SELECT * FROM item_events WHERE item_id=? ORDER BY id LIMIT 1").get(task.id);
  assert.equal(event.kind, "task.created");
  const state = store.db.prepare("SELECT * FROM item_state WHERE item_id=?").get(task.id);
  assert.deepEqual(JSON.parse(state.state_json), { k: 1 });
});

test("an assignment at birth moves the item to ready", () => {
  hierarchy();
  const task = store.task.create({
    storyId: store.db.prepare("SELECT id FROM items WHERE kind='story'").get().id,
    title: "T", assigned: "agent-a", assigneeHarness: "test",
  });
  assert.equal(task.status, "ready");
  assert.equal(task.assignee_agent, "agent-a");
  const event = store.db.prepare(
    "SELECT kind FROM item_events WHERE item_id=? ORDER BY id DESC LIMIT 1",
  ).get(task.id);
  assert.equal(event.kind, "task.assigned");
});

test("update keeps the assignment pair whole and stamps the event", () => {
  hierarchy();
  const storyId = store.db.prepare("SELECT id FROM items WHERE kind='story'").get().id;
  const task = store.task.create({ storyId, title: "T", assigned: "agent-a", assigneeHarness: "test" });
  const before = store.db.prepare("SELECT COUNT(*) AS n FROM item_events WHERE item_id=?").get(task.id).n;
  const updated = store.item.update(task.id, { title: "T2", note: "renamed", actor: "tester" });
  assert.equal(updated.title, "T2");
  // No status change and no event flag: the ledger is untouched.
  const after = store.db.prepare("SELECT COUNT(*) AS n FROM item_events WHERE item_id=?").get(task.id).n;
  assert.equal(after, before);
  const unassigned = store.item.update(task.id, {
    assigned: null, event: true, note: "cleared", actor: "tester",
  });
  assert.equal(unassigned.status, "backlog");
  assert.equal(unassigned.assignee_agent, null);
  const event = store.db.prepare(
    "SELECT * FROM item_events WHERE item_id=? ORDER BY id DESC LIMIT 1",
  ).get(task.id);
  assert.equal(event.kind, "task.updated");
  assert.equal(event.actor, "tester");
});

test("drop cancels the subtree and restore brings the row back", () => {
  const { story } = hierarchy();
  const parent = store.task.create({ storyId: story.id, title: "P", assigned: "a", assigneeHarness: "test" });
  const child = store.task.create({ storyId: parent.id, title: "C" });
  const dropped = store.item.drop(parent.id, { reason: "cleanup", actor: "tester" });
  // `row` is the pre-drop snapshot; the ledger shows the cancellation.
  assert.equal(dropped.row.status, "ready");
  assert.equal(store.item.get(parent.id, { includeDeleted: true }).status, "cancelled");
  assert.equal(store.item.get(child.id, { includeDeleted: true }).status, "cancelled");
  const restored = store.item.restore(child.id);
  assert.equal(restored.status, "backlog");
  assert.equal(store.item.get(parent.id, { includeDeleted: true }).status, "cancelled");
  assert.equal(restored.state_json.priorStatus, undefined);
});
