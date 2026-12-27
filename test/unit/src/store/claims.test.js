// Claim CAS: one winner, the loser gets null, and the assignment survives a
// release so the same worker can re-claim.

import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { makeStore, seedHierarchy, eventsFor } from "./_helpers.js";

const storeUrl = pathToFileURL(path.resolve(import.meta.dirname, "..", "..", "..", "..", "src", "store", "index.js")).href;
let dir;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function seedRaceDb() {
  dir = mkdtempSync(path.join(tmpdir(), "backlog-race-"));
  const dbPath = path.join(dir, "store.sqlite");
  const seed = createStore({ dbPath });
  const epic = seed.epic.create({ title: "E", status: "in_progress" });
  const story = seed.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = seed.task.create({ storyId: story.id, title: "T", executionKind: "manual", status: "ready", assigned: "proc-a", assigneeHarness: "system" });
  seed.close();
  return { dbPath, task };
}

test("claim is CAS — first wins, loser gets null, re-claim after release wins", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const claimed = store.task.claim({ id: task.id, agentId: "agent-a" });
  assert.ok(claimed);
  assert.equal(claimed.status, "in_progress");
  assert.equal(claimed.assigned, "agent-a");
  assert.equal(claimed.lease_seconds, 1800);

  const evs = eventsFor(store, task.id);
  assert.equal(evs.length, 2);
  assert.equal(evs[0].from_status, null);
  assert.equal(evs[0].to_status, "ready");
  assert.equal(evs[0].note, "task created");
  assert.equal(evs[1].from_status, "ready");
  assert.equal(evs[1].to_status, "in_progress");
  assert.equal(evs[1].actor, "agent-a");
  assert.equal(evs[1].note, "claim");

  assert.equal(store.task.claim({ id: task.id, agentId: "agent-b" }), null);
  assert.equal(store.task.claim({ id: task.id, agentId: "agent-a" }), null);

  assert.ok(store.task.release(task.id));
  const again = store.task.claim({ id: task.id, agentId: "agent-a" });
  assert.ok(again, "assigned agent re-claims after release");
  assert.equal(again.status, "in_progress");
});

test("claim event `at` equals the claim's `claimed_at`", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const claimed = store.task.claim({ id: task.id, agentId: "agent-a" });
  assert.equal(claimed.lastEvent.created_at, claimed.claimed_at);
  assert.equal(claimed.lastEvent.note, "claim");
});

test("ready requires an assignment: assign moves backlog to ready, clearing returns backlog", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title: "T" });
  assert.equal(task.status, "backlog");

  assert.throws(
    () => store.task.update(task.id, { status: "ready" }),
    /ready item requires an assignment/
  );

  const assigned = store.task.assign({ id: task.id, agentId: "agent-a", harness: "test" });
  assert.equal(assigned.status, "ready");
  assert.equal(assigned.assignee_harness, "test");
  assert.equal(assigned.assignee_agent, "agent-a");

  const cleared = store.task.assign({ id: task.id, agentId: null });
  assert.equal(cleared.status, "backlog");
  assert.equal(cleared.assignee_agent, null);

  assert.throws(
    () => store.db.prepare("UPDATE item_state SET status='ready', assignee_harness=NULL, assignee_agent=NULL WHERE item_id=?").run(task.id),
    /CHECK constraint failed/
  );
});

test("only the assigned harness:agent pair may claim", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: "agent-a", assigneeHarness: "test",
  });

  assert.equal(store.task.claim({ id: task.id, agentId: "agent-b", harness: "test" }), null);
  assert.equal(store.task.claim({ id: task.id, agentId: "agent-a", harness: "other" }), null);
  const claimed = store.task.claim({ id: task.id, agentId: "agent-a", harness: "test" });
  assert.ok(claimed);
  assert.equal(claimed.status, "in_progress");
});

test("birth is backlog; an assignee on create transitions the item to ready", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });

  const unassigned = store.task.create({ storyId: story.id, title: "plain" });
  assert.equal(unassigned.status, "backlog");
  assert.equal(eventsFor(store, unassigned.id).length, 1);

  const assigned = store.task.create({
    storyId: story.id, title: "routed",
    assigned: "agent-a", assigneeHarness: "test",
  });
  assert.equal(assigned.status, "ready");
  const evs = eventsFor(store, assigned.id);
  assert.equal(evs.length, 2);
  assert.equal(evs[0].to_status, "backlog", "born backlog");
  assert.equal(evs[1].from_status, "backlog");
  assert.equal(evs[1].to_status, "ready");
  assert.equal(evs[1].kind, "task.assigned");
});

// Heartbeats renew a live attempt's lease; only the assigned agent may do it,
// and a heartbeat writes no event row.

test("heartbeat advances last_heartbeat only for the assigned in_progress agent", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.equal(store.task.heartbeat(task.id, "agent-a"), null, "ready task cannot heartbeat");

  const claimed = store.task.claim({ id: task.id, agentId: "agent-a" });
  const beat = store.task.heartbeat(task.id, "agent-a");
  assert.ok(beat);
  assert.ok(beat.last_heartbeat >= claimed.last_heartbeat);
  assert.equal(store.task.heartbeat(task.id, "agent-b"), null, "wrong agent rejected");

  const evCount = eventsFor(store, task.id).length;
  assert.equal(evCount, 2, "heartbeats write no event rows (birth + claim only)");
});

test("an expired lease requeues the task to its own worker", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E-sweep", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S-sweep", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title: "t", status: "ready", executionKind: "manual", assigned: "worker", assigneeHarness: "system" });
  store.task.claim({ id: task.id, agentId: "worker", sessionKey: "s", watchdogMs: 1000 });
  store.task.sweepExpired({ now: Date.now() + 5000 });
  const after = store.task.get(task.id);
  assert.equal(after.status, "ready");
  assert.equal(after.assigned, "worker", "the owner is kept so a dispatcher can re-wake it");
  assert.equal(after.attempt_count, 1);
});

test("heartbeat renews the claim lease — a live agent is never swept", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.task.claim({ id: task.id, agentId: "agent-a", watchdogMs: 60 * 1000 });
  store.db.prepare("UPDATE attempts SET claimed_at=1, heartbeat_at=1 WHERE item_id=? AND ended_at IS NULL").run(task.id);
  const beat = store.task.heartbeat(task.id, "agent-a");
  assert.ok(beat, "heartbeat accepted");
  assert.ok(beat.claim_expires_at > Date.now(), "lease renewed into the future");
  assert.deepEqual(store.task.sweepExpired({}), [], "nothing swept");
  assert.equal(store.task.get(task.id).status, "in_progress");
});

test("four processes race one claim: exactly one winner, exactly one claim event", async () => {
  const { dbPath, task } = seedRaceDb();
  const childScript = `
    import { createStore } from ${JSON.stringify(storeUrl)};
    const s = createStore({ dbPath: process.env.RACE_DB });
    const r = s.task.claim({ id: process.env.RACE_TASK, agentId: process.env.RACE_AGENT });
    process.stdout.write(JSON.stringify({ ok: !!r }));
    s.close();
  `;
  const claim = (agent) => new Promise((resolve) => {
    execFile(process.execPath, ["--input-type=module", "-e", childScript],
      { env: { ...process.env, RACE_DB: dbPath, RACE_TASK: task.id, RACE_AGENT: agent } },
      (err, stdout) => {
        if (err) return resolve({ ok: false, err: String(err) });
        try { resolve(JSON.parse(stdout)); } catch { resolve({ ok: false, err: stdout }); }
      });
  });
  const results = await Promise.all(["proc-a", "proc-b", "proc-c", "proc-d"].map(claim));
  const losers = results.filter((r) => !r.ok), winners = results.filter((r) => r.ok);
  assert.equal(winners.length, 1, `exactly one winner, got ${winners.length}: ${JSON.stringify(results)}`);
  assert.equal(losers.length, 3);

  const check = createStore({ dbPath });
  const claimEvents = check.db
    .prepare("SELECT * FROM item_events WHERE item_id=? AND note='claim'")
    .all(task.id);
  assert.equal(claimEvents.length, 1, "the claim event row is transactional — one per race");
  assert.equal(check.task.get(task.id).status, "in_progress");
  check.close();
});
