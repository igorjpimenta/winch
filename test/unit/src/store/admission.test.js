// The offer race: two writers offer the same queued row at once. The live
// attempt index makes the loser a no-op; a constraint error would abort the
// whole reconcile cycle.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { toEventMessage } from "../../../../src/dispatch/envelope.js";
import { observe } from "../../../../src/dispatch/core.js";

let dir, store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-admission-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite"), config: { dispatchOfferMs: 50 } });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function queuedTask() {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title: "T", status: "backlog" });
  store.task.assign({ id: task.id, agentId: "worker", harness: "test", actor: "test" });
  const row = store.db.prepare("SELECT * FROM item_events WHERE item_id=? ORDER BY id DESC LIMIT 1").get(task.id);
  observe(store, toEventMessage(store, row));
  return task;
}

test("a second writer offering the same row does not abort the cycle", () => {
  queuedTask();
  const queued = store.admission.queued("test")[0];
  assert.ok(queued, "the event admitted the task");
  store.db.prepare("INSERT INTO admission_attempts(admission_id, attempt_no, offered_at) VALUES (?, 1, ?)").run(queued.id, Date.now());
  assert.equal(store.admission.markOffered(queued.id, Date.now()), null,
    "the loser of the race is a no-op, not a constraint error");
  assert.equal(store.admission.get(queued.id).status, "queued", "the row stays queued for the winner");
});
