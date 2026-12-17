import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../../../../src/store/core.js";
import { createAttemptApi } from "../../../../src/store/attempts.js";
import { makeStore } from "./_helpers.js";

function setup(t) {
  const store = makeStore(t);
  const core = createCore({ db: store.db, cfg: store.config });
  const attempts = createAttemptApi({ core });
  const epic = store.item.create({ kind: "epic", title: "E", emit: false });
  const story = store.item.create({ kind: "story", parentId: epic.id, title: "S", emit: false });
  const task = store.item.create({ kind: "task", parentId: story.id, title: "T", emit: false });
  const task2 = store.item.create({ kind: "task", parentId: story.id, title: "T2", emit: false });
  const session = core.ensureSession({ harness: "test", agentId: "a", externalSessionId: "s1", itemId: task.id });
  const session2 = core.ensureSession({ harness: "test", agentId: "a", externalSessionId: "s2", itemId: task2.id });
  return { store, core, attempts, task, task2, session, session2 };
}

test("attempt.list orders newest first and filters by item, status, and live", (t) => {
  const { core, attempts, task, task2, session, session2 } = setup(t);
  const a1 = core.createAttempt({
    itemId: task.id, sessionId: session.id, status: "released",
    claimedAt: 1000, leaseSeconds: 60, endedAt: 1500, result: { summary: "first" },
  });
  const a2 = core.createAttempt({
    itemId: task.id, sessionId: session.id, status: "running",
    claimedAt: 2000, leaseSeconds: 90, result: { summary: "second" },
  });
  const a3 = core.createAttempt({
    itemId: task2.id, sessionId: session2.id, status: "running",
    claimedAt: 3000, leaseSeconds: 30,
  });

  assert.deepEqual(attempts.list({ itemId: task.id }).map((a) => a.attempt_no), [2, 1]);
  assert.deepEqual(attempts.list({ itemId: task.id }).map((a) => a.id), [a2.id, a1.id]);
  assert.deepEqual(attempts.list({ itemId: task2.id }).map((a) => a.id), [a3.id]);
  assert.deepEqual(new Set(attempts.list().map((a) => a.id)), new Set([a1.id, a2.id, a3.id]));
  assert.deepEqual(attempts.list({ status: "released" }).map((a) => a.id), [a1.id]);
  assert.deepEqual(attempts.list({ status: "done" }), []);
  assert.deepEqual(attempts.list({ itemId: task.id, status: "running" }).map((a) => a.id), [a2.id]);
  assert.deepEqual(new Set(attempts.list({ live: true }).map((a) => a.id)), new Set([a2.id, a3.id]));
  assert.deepEqual(attempts.list({ itemId: task.id, live: true }).map((a) => a.id), [a2.id]);
  assert.deepEqual(attempts.list({ itemId: task.id, live: true, status: "released" }), []);
});

test("attempt.get returns a row or null", (t) => {
  const { core, attempts, task, session } = setup(t);
  const attempt = core.createAttempt({ itemId: task.id, sessionId: session.id, claimedAt: 1000, leaseSeconds: 60 });

  const row = attempts.get(attempt.id);
  assert.equal(row.id, attempt.id);
  assert.equal(row.item_id, task.id);
  assert.equal(row.status, "running");
  assert.equal(attempts.get("ATT-missing"), null);
});

test("attempt.end updates the attempt, preserves fields via COALESCE, and returns null for unknown ids", (t) => {
  const { core, attempts, task, session } = setup(t);
  const attempt = core.createAttempt({
    itemId: task.id, sessionId: session.id, claimedAt: 1000, leaseSeconds: 60,
    result: { summary: "initial" },
  });

  const failed = attempts.end(attempt.id, { status: "failed", endedAt: 2500, errorType: "timeout" });
  assert.equal(failed.id, attempt.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.ended_at, 2500);
  assert.equal(failed.error_type, "timeout");
  assert.equal(failed.result_summary, "initial");
  assert.deepEqual(attempts.get(attempt.id), failed);
  assert.deepEqual(attempts.list({ itemId: task.id, live: true }), []);

  const done = attempts.end(attempt.id, {
    status: "done", endedAt: 2600, result: { summary: "final" }, gateRecord: { type: "review" },
  });
  assert.equal(done.status, "done");
  assert.equal(done.ended_at, 2600);
  assert.equal(done.result_summary, "final");
  assert.equal(done.gate_type, "review");
  assert.equal(done.error_type, "timeout");

  assert.equal(attempts.end("ATT-missing", { status: "done", endedAt: 1 }), null);
});
