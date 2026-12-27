// Claim lifecycle: acquire a task, heartbeat its lease, release it, and the
// direct assignment path. Claim and release each write the attempt and event
// in the same BEGIN IMMEDIATE transaction.

import { HUMAN_AGENT, HUMAN_HARNESS, resolveAssignmentPair } from "../identity/reserved.js";
import { describeUnmet } from "../capabilities/index.js";

function liveAdmissionLease(db, id, h) {
  return db.prepare(`
    SELECT aa.lease_epoch, aa.active_consumer_id
      FROM admission_queue q
      JOIN admission_attempts aa ON aa.admission_id=q.id AND aa.ended_at IS NULL
     WHERE q.item_id=? AND q.harness=? AND q.status IN ('offered','accepted') AND q.ended_at IS NULL
     ORDER BY aa.attempt_no DESC LIMIT 1
  `).get(id, h);
}

function stampAdmissionConsumer(db, id, consumerId) {
  db.prepare(`
    UPDATE admission_attempts SET consumer_id=?
     WHERE ended_at IS NULL
       AND admission_id IN (
         SELECT id FROM admission_queue
          WHERE item_id=? AND status IN ('offered','accepted') AND ended_at IS NULL
       )
  `).run(consumerId, id);
}

function claimPrecheck(ctx, { id, agentId, harness, session, sessionKey, watchdogMs }) {
  const { cfg, now, splitSessionKey } = ctx.core;
  const row = ctx.apis.item.get(id);
  if (!row || row.kind !== "task") return null;
  const parsed = splitSessionKey(sessionKey);
  const h = harness ?? parsed?.harness ?? "system";
  if (agentId === HUMAN_AGENT || h === HUMAN_HARNESS) return null;
  const extSession = session ?? parsed?.session ?? `store-${agentId}`;
  const t = now();
  const leaseMs = watchdogMs ?? cfg.leaseSeconds * 1000;
  return { row, h, extSession, t, leaseSeconds: Math.floor(leaseMs / 1000) };
}

function claimCas(db, opts, pre) {
  const { id, agentId } = opts;
  const { h, t } = pre;
  const r = db.prepare(`
    UPDATE item_state SET status='in_progress', assignee_harness=?, assignee_agent=?, updated_at=?
     WHERE item_id=? AND status='ready' AND deleted_at IS NULL
       AND assignee_agent=? AND assignee_harness=?
  `).run(h, agentId, t, id, agentId, h);
  return r.changes > 0;
}

function claimEvent(ctx, { id, agentId }, attempt, sess, t) {
  return ctx.core.appendEvent({
    itemId: id, attemptId: attempt.id, sessionId: sess.id,
    fromStatus: "ready", toStatus: "in_progress", kind: "task.claimed",
    actor: agentId, note: "claim", at: t,
  });
}

function claimTxn(ctx, opts, pre) {
  const { db, ensureSession, createAttempt } = ctx.core;
  const { id, agentId, consumerId, ownerInstance } = opts;
  const { h, extSession, t, leaseSeconds, row } = pre;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!claimCas(db, opts, pre)) { db.exec("ROLLBACK"); return null; }
    const parentSessionId = row.state_json?.fanout?.parentSessionId ?? null;
    const sess = ensureSession({ harness: h, agentId, externalSessionId: extSession, itemId: id, kind: "claim", parentSessionId });
    const liveAdmission = liveAdmissionLease(db, id, h);
    if (consumerId && liveAdmission?.active_consumer_id && liveAdmission.active_consumer_id !== consumerId) {
      db.exec("ROLLBACK");
      return null;
    }
    const leaseEpoch = consumerId ? Math.max(1, liveAdmission?.lease_epoch ?? 0) : 0;
    const attempt = createAttempt({
      itemId: id, sessionId: sess.id, status: "running", claimedAt: t, leaseSeconds,
      consumerId, ownerInstance, leaseEpoch,
    });
    if (consumerId) stampAdmissionConsumer(db, id, consumerId);
    const eventId = claimEvent(ctx, opts, attempt, sess, t);
    db.exec("COMMIT");
    return { attempt, leaseEpoch, eventId };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function claim(ctx, opts = {}) {
  const pre = claimPrecheck(ctx, opts);
  if (!pre) return null;
  const done = claimTxn(ctx, opts, pre);
  if (!done) return null;
  const task = ctx.apis.task.get(opts.id);
  task.attempt_id = done.attempt.id;
  task.owner_instance = opts.ownerInstance;
  task.lease_epoch = done.leaseEpoch;
  task.lastEvent = ctx.core.eventById(done.eventId);
  return task;
}

function assignStatus({ apis }, existing, pair) {
  let status = existing.status;
  if ((pair.agent === null || pair.agent === undefined) && status === "ready") status = "backlog";
  else if (pair.agent !== null && pair.agent !== undefined && status === "backlog") status = "ready";
  // Readiness promises the task's declared layers exist; a missing layer
  // must fail here, where an operator can still provision it, not inside a
  // session that already started in the fallback directory.
  if (status === "ready") {
    const missing = apis.capability?.unmet?.(existing.id) ?? [];
    if (missing.length) throw new Error(`${existing.id} cannot be ready: ${describeUnmet(missing)}`);
  }
  return status;
}

function assignTxn(ctx, id, { status, pair, t, tags, actor }, existing) {
  const { db, appendEvent } = ctx.core;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE item_state SET revision=revision+1, status=?, assignee_harness=?, assignee_agent=?, updated_at=? WHERE item_id=?")
      .run(status, pair.harness, pair.agent, t, id);
    if (tags !== undefined) {
      db.prepare("DELETE FROM item_tags WHERE item_id=?").run(id);
      for (const tag of tags ?? []) {
        db.prepare("INSERT OR IGNORE INTO item_tags(item_id, tag, source, created_at) VALUES (?, ?, ?, ?)")
          .run(id, String(tag), "assign", t);
      }
    }
    appendEvent({
      itemId: id, fromStatus: existing.status, toStatus: status, kind: "task.assigned",
      actor, note: `assign ${pair.agent ?? "nobody"}`, at: t,
    });
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function assign(ctx, { id, agentId = null, harness = null, actor = "system", tags }) {
  const existing = ctx.apis.task.get(id);
  if (!existing) throw new Error(`task not found: ${id}`);
  const next = agentId === "" ? null : (agentId ?? null);
  if (existing.status === "in_progress" && (existing.assigned ?? null) !== next) {
    throw new Error(`${existing.id} is in_progress by ${existing.assigned ?? "nobody"}; wait for release before reassigning`);
  }
  const pair = resolveAssignmentPair(next, harness);
  if ((pair.agent !== null && pair.agent !== undefined) && (pair.harness === null || pair.harness === undefined)) {
    throw new Error(`assignment requires a harness: ${id}`);
  }
  const t = ctx.core.now();
  const status = assignStatus(ctx, existing, pair);
  assignTxn(ctx, id, { status, pair, t, tags, actor }, existing);
  return ctx.apis.task.get(id);
}

function heartbeatExact(ctx, { id, agentId, attemptId, leaseEpoch }, t) {
  const { db } = ctx.core;
  const exact = db.prepare(`
    UPDATE attempts SET heartbeat_at=?
     WHERE id=? AND item_id=? AND ended_at IS NULL
       AND (lease_epoch = 0 OR lease_epoch = ?)
       AND session_id IN (SELECT id FROM work_sessions WHERE agent_id=?)
  `).run(t, attemptId, id, leaseEpoch, agentId);
  if (exact.changes === 0) return null;
  db.prepare("UPDATE item_state SET updated_at=? WHERE item_id=?").run(t, id);
  return ctx.apis.task.get(id);
}

function healMissingAttempt(ctx, id, agentId, t) {
  const { db, cfg, ensureSession, createAttempt } = ctx.core;
  // A live attempt that did not match is a stale session, not a missing
  // attempt. Only heal when there is genuinely no live attempt.
  const live = db.prepare("SELECT id FROM attempts WHERE item_id=? AND ended_at IS NULL").get(id);
  if (live) return false;
  // A live item_state row can exist without an attempt when seeded
  // directly; heal it rather than refusing a heartbeat the row's status
  // allows.
  const row = ctx.apis.item.get(id);
  if (!row || row.status !== "in_progress" || row.assignee_agent !== agentId) return false;
  const session = ensureSession({
    harness: row.assignee_harness ?? "system",
    agentId, externalSessionId: `heartbeat-${id}`, itemId: id, kind: "system",
  });
  createAttempt({ itemId: id, sessionId: session.id, status: "running", claimedAt: t, leaseSeconds: cfg.leaseSeconds });
  return true;
}

function heartbeatLatest(ctx, { id, agentId, leaseEpoch }, t) {
  const { db } = ctx.core;
  const r = db.prepare(`
    UPDATE attempts SET heartbeat_at=?
     WHERE item_id=? AND ended_at IS NULL
       AND (lease_epoch = 0 OR lease_epoch = ?)
       AND session_id IN (SELECT id FROM work_sessions WHERE agent_id=?)
  `).run(t, id, leaseEpoch, agentId);
  if (r.changes === 0) {
    if (!healMissingAttempt(ctx, id, agentId, t)) return null;
    if (db.prepare("UPDATE attempts SET heartbeat_at=? WHERE item_id=? AND ended_at IS NULL").run(t, id).changes === 0) return null;
  }
  db.prepare("UPDATE item_state SET updated_at=? WHERE item_id=?").run(t, id);
  return ctx.apis.task.get(id);
}

function heartbeat(ctx, id, agentId, attemptId = null, leaseEpoch = null) {
  const t = ctx.core.now();
  const opts = { id, agentId, attemptId, leaseEpoch };
  if (attemptId) return heartbeatExact(ctx, opts, t);
  return heartbeatLatest(ctx, opts, t);
}

function release(ctx, id, note = "release", at = ctx.core.now()) {
  const { db, liveAttempt, endAttempt, appendEvent, eventById } = ctx.core;
  db.exec("BEGIN IMMEDIATE");
  try {
    const live = liveAttempt(id);
    if (!live) { db.exec("ROLLBACK"); return null; }
    endAttempt(live.id, { status: "released", endedAt: at });
    const row = ctx.apis.item.get(id);
    const status = row?.assignee_harness && row?.assignee_agent ? "ready" : "backlog";
    db.prepare("UPDATE item_state SET revision=revision+1, status=?, updated_at=? WHERE item_id=?").run(status, at, id);
    const eventId = appendEvent({
      itemId: id, attemptId: live.id, sessionId: live.session_id,
      fromStatus: "in_progress", toStatus: status, kind: "task.released",
      actor: null, note, at,
    });
    db.exec("COMMIT");
    const task = ctx.apis.task.get(id);
    task.lastEvent = eventById(eventId);
    return task;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function createClaimMethods({ core, apis }) {
  const ctx = { core, apis };
  return {
    claim: (opts = {}) => claim(ctx, opts),
    assign: (opts = {}) => assign(ctx, opts),
    heartbeat: (id, agentId, attemptId = null, leaseEpoch = null) => heartbeat(ctx, id, agentId, attemptId, leaseEpoch),
    release: (id, note = "release", at = core.now()) => release(ctx, id, note, at),
  };
}
