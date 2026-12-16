import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStore } from "./_helpers.js";

function seed(store) {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title: "T", status: "ready", assigned: "a", assigneeHarness: "test" });
  return { epic, story, task };
}

test("resume.ensure is idempotent per item, attempt key, and consumer", (t) => {
  const store = makeStore(t);
  const { task } = seed(store);

  const first = store.resume.ensure({ itemId: task.id, attemptKey: "k1", attemptNo: 2, consumerId: "c1", at: 1000 });
  assert.equal(first.item_id, task.id);
  assert.equal(first.attempt_key, "k1");
  assert.equal(first.consumer_id, "c1");
  assert.equal(first.attempt_no, 2);
  assert.equal(first.handed_at, 1000);
  assert.equal(first.settled_at, null);
  assert.equal(first.created_at, 1000);
  assert.equal(first.updated_at, 1000);

  const again = store.resume.ensure({ itemId: task.id, attemptKey: "k1", consumerId: "c1", at: 2000 });
  assert.equal(again.id, first.id);
  assert.equal(again.handed_at, 1000);
  assert.equal(again.attempt_no, 2);

  const otherConsumer = store.resume.ensure({ itemId: task.id, attemptKey: "k1", consumerId: "c2", at: 3000 });
  const otherKey = store.resume.ensure({ itemId: task.id, attemptKey: "k2", consumerId: "c1", at: 3000 });
  assert.notEqual(otherConsumer.id, first.id);
  assert.notEqual(otherKey.id, first.id);
  assert.equal(otherConsumer.handed_at, 3000);
  assert.equal(otherKey.handed_at, 3000);
  assert.equal(store.resume.ensure({ itemId: task.id, attemptKey: "k1", consumerId: "c1", at: 4000 }).id, first.id);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM resume_deliveries WHERE item_id=?").get(task.id).n, 3);
});

test("resume.hand creates or re-hands a delivery and resets settlement", (t) => {
  const store = makeStore(t);
  const { task } = seed(store);

  const handed = store.resume.hand({ itemId: task.id, attemptKey: "k1", attemptNo: 1, consumerId: "c1", at: 1000 });
  assert.equal(handed.handed_at, 1000);
  assert.equal(handed.settled_at, null);
  assert.equal(handed.created_at, 1000);
  assert.equal(handed.attempt_no, 1);

  assert.equal(store.resume.settle({ itemId: task.id, attemptKey: "k1", consumerId: "c1", at: 1500 }), 1);
  const rehanded = store.resume.hand({ itemId: task.id, attemptKey: "k1", attemptNo: 2, consumerId: "c1", at: 2000 });
  assert.equal(rehanded.id, handed.id);
  assert.equal(rehanded.handed_at, 2000);
  assert.equal(rehanded.settled_at, null);
  assert.equal(rehanded.attempt_no, 2);
  assert.equal(rehanded.created_at, 1000);
  assert.equal(rehanded.updated_at, 2000);
  assert.equal(store.resume.isRunning(task.id, { attemptKey: "k1", consumerId: "c1" }), true);
});

test("resume.settle targets unsettled rows by item, attempt key, and consumer", (t) => {
  const store = makeStore(t);
  const { story, task } = seed(store);
  store.resume.hand({ itemId: task.id, attemptKey: "k1", consumerId: "c1", at: 100 });
  store.resume.hand({ itemId: task.id, attemptKey: "k2", consumerId: "c1", at: 100 });
  store.resume.hand({ itemId: task.id, attemptKey: "k1", consumerId: "c2", at: 100 });
  store.resume.hand({ itemId: story.id, attemptKey: "k1", consumerId: "c1", at: 100 });
  const row = (itemId, key, consumer) => store.db.prepare(
    "SELECT * FROM resume_deliveries WHERE item_id=? AND attempt_key=? AND consumer_id=?"
  ).get(itemId, key, consumer);

  assert.equal(store.resume.settle({ itemId: task.id, attemptKey: "k1", consumerId: "c1", at: 1000 }), 1);
  assert.equal(row(task.id, "k1", "c1").settled_at, 1000);
  assert.equal(row(task.id, "k1", "c1").updated_at, 1000);
  assert.equal(row(task.id, "k1", "c1").handed_at, 100);
  assert.equal(row(task.id, "k2", "c1").settled_at, null);
  assert.equal(store.resume.settle({ itemId: task.id, attemptKey: "k1", consumerId: "c1", at: 1100 }), 0);

  assert.equal(store.resume.settle({ itemId: task.id, attemptKey: "k2", at: 1200 }), 1);
  assert.equal(row(task.id, "k2", "c1").settled_at, 1200);
  assert.equal(store.resume.settle({ itemId: task.id, consumerId: "c2", at: 1300 }), 1);
  assert.equal(row(task.id, "k1", "c2").settled_at, 1300);
  assert.equal(row(story.id, "k1", "c1").settled_at, null);

  assert.equal(store.resume.settle({ itemId: story.id, at: 1400 }), 1);
  assert.equal(row(story.id, "k1", "c1").settled_at, 1400);
  assert.equal(row(story.id, "k1", "c1").updated_at, 1400);
  assert.equal(store.resume.settle({ itemId: story.id, at: 1500 }), 0);
});

test("resume.isRunning respects settlement, handed_at cutoff, and filters", (t) => {
  const store = makeStore(t);
  const { task } = seed(store);
  store.resume.hand({ itemId: task.id, attemptKey: "k1", consumerId: "c1", at: 1000 });
  store.resume.hand({ itemId: task.id, attemptKey: "k2", consumerId: "c2", at: 2000 });

  assert.equal(store.resume.isRunning(task.id), true);
  assert.equal(store.resume.isRunning("ITM-missing"), false);
  assert.equal(store.resume.isRunning(task.id, { after: 1000 }), true);
  assert.equal(store.resume.isRunning(task.id, { after: 1001 }), true);
  assert.equal(store.resume.isRunning(task.id, { attemptKey: "k1", after: 1001 }), false);
  assert.equal(store.resume.isRunning(task.id, { consumerId: "c2", after: 2000 }), true);
  assert.equal(store.resume.isRunning(task.id, { consumerId: "c2", after: 2001 }), false);

  store.resume.settle({ itemId: task.id, attemptKey: "k1", consumerId: "c1", at: 3000 });
  assert.equal(store.resume.isRunning(task.id, { attemptKey: "k1" }), false);
  assert.equal(store.resume.isRunning(task.id, { attemptKey: "k2" }), true);
  store.resume.settle({ itemId: task.id, consumerId: "c2", at: 4000 });
  assert.equal(store.resume.isRunning(task.id), false);
});

test("resume.prune drops stale, non-running, and old rows at the cutoff boundary", (t) => {
  const store = makeStore(t);
  const { story, task } = seed(store);
  const inProgress = store.task.create({ storyId: story.id, title: "IP", status: "ready", assigned: "b", assigneeHarness: "test" });
  store.task.update(inProgress.id, { status: "in_progress" });

  store.resume.hand({ itemId: inProgress.id, attemptKey: "ip-stay", consumerId: "c1", at: 9000 });
  store.resume.hand({ itemId: inProgress.id, attemptKey: "ip-old", consumerId: "c1", at: 8999 });
  store.resume.hand({ itemId: task.id, attemptKey: "ready-fresh", consumerId: "c1", at: 9999 });
  store.resume.hand({ itemId: task.id, attemptKey: "ready-settled", consumerId: "c1", at: 9999 });
  store.resume.settle({ itemId: task.id, attemptKey: "ready-settled", consumerId: "c1", at: 9999 });
  store.resume.hand({ itemId: task.id, attemptKey: "ready-old-settled", consumerId: "c1", at: 8000 });
  store.resume.settle({ itemId: task.id, attemptKey: "ready-old-settled", consumerId: "c1", at: 8000 });

  assert.equal(store.resume.prune({ at: 10000, keepMs: 1000 }), 3);
  const remaining = store.db.prepare("SELECT item_id, attempt_key FROM resume_deliveries ORDER BY attempt_key").all();
  assert.deepEqual(remaining, [
    { item_id: inProgress.id, attempt_key: "ip-stay" },
    { item_id: task.id, attempt_key: "ready-settled" },
  ]);
});

test("resume.runningCount counts distinct live item/attempt keys per consumer after cutoff", (t) => {
  const store = makeStore(t);
  const { story, task } = seed(store);
  store.resume.hand({ itemId: task.id, attemptKey: "k1", consumerId: "c1", at: 1000 });
  store.resume.hand({ itemId: task.id, attemptKey: "k2", consumerId: "c1", at: 2000 });
  store.resume.hand({ itemId: story.id, attemptKey: "k1", consumerId: "c1", at: 2000 });
  store.resume.hand({ itemId: task.id, attemptKey: "k1", consumerId: "c2", at: 3000 });

  assert.equal(store.resume.runningCount("c1"), 3);
  assert.equal(store.resume.runningCount("c1", { after: 2000 }), 2);
  assert.equal(store.resume.runningCount("c1", { after: 2001 }), 0);
  assert.equal(store.resume.runningCount("c2"), 1);
  assert.equal(store.resume.runningCount("nobody"), 0);
  store.resume.settle({ itemId: task.id, attemptKey: "k2", consumerId: "c1", at: 4000 });
  assert.equal(store.resume.runningCount("c1"), 2);
});
