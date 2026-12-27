// Durable wake admission. The queue is the identity and route; delivery
// attempts live in admission_attempts so offer/accept/retry history has one
// grain. Offer TTL, backoff, and executor ownership are attempt facts.
// Wake expiry and lease acceptance live in admission-wake.js.

import { newAdmissionId } from "./ids.js";
import { HUMAN_HARNESS } from "../identity/reserved.js";
import { createAdmissionWakeApi } from "./admission-wake.js";

const LIVE = "ended_at IS NULL";

function admissionLiveAttempt(ctx, admissionId) {
  return ctx.db.prepare(`
    SELECT * FROM admission_attempts
     WHERE admission_id=? AND ended_at IS NULL
     ORDER BY attempt_no DESC LIMIT 1
  `).get(admissionId) ?? null;
}

function attemptCount(ctx, admissionId) {
  return ctx.db.prepare("SELECT COUNT(*) AS n FROM admission_attempts WHERE admission_id=?").get(admissionId).n;
}

function admissionRow(ctx, id) {
  const row = ctx.db.prepare("SELECT * FROM admission_queue WHERE id=?").get(id);
  if (!row) return null;
  const attempt = admissionLiveAttempt(ctx, id);
  return {
    ...row,
    offers: attemptCount(ctx, id),
    attempt_no: attempt?.attempt_no ?? null,
    executor_id: attempt?.executor_id ?? null,
    active_consumer_id: attempt?.active_consumer_id ?? null,
    lease_epoch: attempt?.lease_epoch ?? 0,
    lease_until: attempt?.lease_until ?? null,
    offered_at: attempt?.offered_at ?? null,
    accepted_at: attempt?.accepted_at ?? null,
  };
}

function endAttempts(ctx, ids, at) {
  if (!ids.length) return;
  const marks = ids.map(() => "?").join(",");
  ctx.db.prepare(`UPDATE admission_attempts SET ended_at=? WHERE admission_id IN (${marks}) AND ended_at IS NULL`)
    .run(at, ...ids);
}

function admissionLive(ctx, itemId, harness) {
  return ctx.db.prepare(`SELECT * FROM admission_queue WHERE item_id=? AND harness=? AND ${LIVE}`)
    .get(itemId, harness) ?? null;
}

function enqueueExisting(ctx, existing, { kind, agentId, eventId }, at) {
  if (existing.status === "active") return admissionRow(ctx, existing.id);
  if (existing.event_id === eventId && existing.agent_id === agentId && existing.kind === kind) {
    return admissionRow(ctx, existing.id);
  }
  const reset = existing.status === "offered" || existing.status === "accepted" || existing.status === "expired";
  if (reset) endAttempts(ctx, [existing.id], at);
  ctx.db.prepare(`
    UPDATE admission_queue
       SET kind=?, agent_id=?, event_id=?, status=?
     WHERE id=?
  `).run(kind, agentId, eventId, reset ? "queued" : existing.status, existing.id);
  return admissionRow(ctx, existing.id);
}

function enqueue(ctx, { kind, itemId, harness, agentId, eventId = null, at = ctx.now() } = {}) {
  if (!itemId || !harness || !agentId) return null;
  if (eventId !== null && eventId !== undefined) {
    const seen = ctx.db.prepare(`
      SELECT id FROM admission_queue
       WHERE event_id=? AND kind=? AND item_id=? AND agent_id=? LIMIT 1
    `).get(eventId, kind, itemId, agentId);
    if (seen) return admissionRow(ctx, seen.id);
  }
  const existing = admissionLive(ctx, itemId, harness);
  if (existing) return enqueueExisting(ctx, existing, { kind, agentId, eventId }, at);
  const id = newAdmissionId();
  ctx.db.prepare(`
    INSERT INTO admission_queue(id, kind, item_id, harness, agent_id, status, event_id, created_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)
  `).run(id, kind, itemId, harness, agentId, eventId, at);
  return admissionRow(ctx, id);
}

function queued(ctx, harness, at = ctx.now(), limit = null) {
  const sql = `SELECT * FROM admission_queue
                WHERE status='queued' AND ended_at IS NULL
                  AND (harness=? OR harness='*')
                ORDER BY created_at ASC, id ASC${limit ? " LIMIT ?" : ""}`;
  return limit ? ctx.db.prepare(sql).all(harness, limit) : ctx.db.prepare(sql).all(harness);
}

function offers(ctx, harness) {
  return ctx.db.prepare(`SELECT * FROM admission_queue
                          WHERE status='offered' AND ended_at IS NULL
                            AND (harness=? OR harness='*')
                          ORDER BY created_at ASC, id ASC`).all(harness);
}

function markOffered(ctx, id, at = ctx.now(), { activeConsumerId = null, leaseMs = null, pickActive = null } = {}) {
  const row = ctx.db.prepare("SELECT * FROM admission_queue WHERE id=? AND status='queued' AND ended_at IS NULL").get(id);
  if (!row) return null;
  const attemptNo = ctx.db.prepare(
    "SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM admission_attempts WHERE admission_id=?"
  ).get(id).n;
  const active = activeConsumerId ?? (typeof pickActive === "function" ? pickActive(attemptNo) : null);
  // Two writers can offer the same queued row at once (a probe racing the
  // pump). The live-attempt index makes the loser a no-op instead of a
  // constraint error that aborts the whole reconcile cycle.
  const inserted = ctx.db.prepare(`
    INSERT INTO admission_attempts(admission_id, attempt_no, offered_at, active_consumer_id, lease_until)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(admission_id) WHERE ended_at IS NULL DO NOTHING
  `).run(id, attemptNo, at, active, (leaseMs === null || leaseMs === undefined) ? null : at + leaseMs);
  if (inserted.changes === 0) return null;
  const r = ctx.db.prepare("UPDATE admission_queue SET status='offered' WHERE id=? AND status='queued' AND ended_at IS NULL")
    .run(id);
  if (r.changes === 0) {
    ctx.db.prepare("DELETE FROM admission_attempts WHERE admission_id=? AND attempt_no=?").run(id, attemptNo);
    return null;
  }
  return admissionRow(ctx, id);
}

function fail(ctx, id, at = ctx.now()) {
  endAttempts(ctx, [id], at);
  ctx.db.prepare("UPDATE admission_queue SET status='expired' WHERE id=? AND status='offered' AND ended_at IS NULL").run(id);
}

function requeue(ctx, id, at = ctx.now()) {
  endAttempts(ctx, [id], at);
  ctx.db.prepare(`
    UPDATE admission_queue SET status='queued'
     WHERE id=? AND status IN ('offered','accepted') AND ended_at IS NULL
  `).run(id);
}

function activate(ctx, itemId, harness, at = ctx.now()) {
  const ids = ctx.db.prepare(`
    SELECT id FROM admission_queue
     WHERE item_id=? AND ended_at IS NULL AND status IN ('queued','offered','accepted')
       AND (harness=? OR harness='*')
  `).all(itemId, harness).map((r) => r.id);
  endAttempts(ctx, ids, at);
  ctx.db.prepare(`
    UPDATE admission_queue SET status='active'
     WHERE item_id=? AND ended_at IS NULL AND status IN ('queued','offered','accepted')
       AND (harness=? OR harness='*')
  `).run(itemId, harness);
}

function release(ctx, itemId, status, at = ctx.now(), exceptEventId = null) {
  const terminal = status === "done" || status === "cancelled";
  const hasExcept = exceptEventId !== null && exceptEventId !== undefined;
  const skip = hasExcept ? " AND (event_id IS NULL OR event_id != ?)" : "";
  const args = hasExcept ? [itemId, exceptEventId] : [itemId];
  const ids = ctx.db.prepare(`SELECT id FROM admission_queue WHERE item_id=? AND ended_at IS NULL${skip}`)
    .all(...args).map((r) => r.id);
  endAttempts(ctx, ids, at);
  const sql = `UPDATE admission_queue SET status=?, ended_at=? WHERE item_id=? AND ended_at IS NULL${skip}`;
  const updateArgs = [terminal ? status : "done", at, ...args];
  ctx.db.prepare(sql).run(...updateArgs);
}

function resetOffers(ctx, at = ctx.now()) {
  const ids = ctx.db.prepare("SELECT id FROM admission_queue WHERE status IN ('offered','accepted') AND ended_at IS NULL")
    .all().map((r) => r.id);
  endAttempts(ctx, ids, at);
  ctx.db.prepare("UPDATE admission_queue SET status='queued' WHERE status IN ('offered','accepted') AND ended_at IS NULL")
    .run();
}

function lastEventId(ctx) {
  return ctx.db.prepare("SELECT COALESCE(MAX(event_id), 0) AS id FROM admission_queue").get().id;
}

function setParentCursor(ctx, itemId, at = ctx.now()) {
  const child = ctx.db.prepare("SELECT parent_id, child_key FROM items WHERE id=?").get(itemId);
  if (!child?.child_key || !child.parent_id) return;
  ctx.db.prepare(`
    UPDATE item_state SET state_json=json_set(state_json, '$.currentChildKey', ?), updated_at=?
     WHERE item_id=? AND deleted_at IS NULL
  `).run(child.child_key, at, child.parent_id);
}

function slots(ctx) {
  const active = new Map();
  for (const r of ctx.db.prepare(`
    SELECT assignee_harness AS harness, COUNT(*) AS n
      FROM item_state
     WHERE status='in_progress' AND deleted_at IS NULL AND assignee_harness IS NOT NULL
       AND assignee_harness != ?
     GROUP BY assignee_harness
  `).all(HUMAN_HARNESS)) active.set(r.harness, r.n);
  const reserved = new Map();
  for (const r of ctx.db.prepare(`
    SELECT harness, COUNT(*) AS n
      FROM admission_queue
     WHERE status IN ('offered','accepted') AND ended_at IS NULL
     GROUP BY harness
  `).all()) reserved.set(r.harness, r.n);
  return { active, reserved };
}

function slotCount(ctx, harness) {
  const { active, reserved } = slots(ctx);
  return (active.get(harness) ?? 0) + (reserved.get(harness) ?? 0);
}

function globalSlotCount(ctx) {
  const { active, reserved } = slots(ctx);
  let n = 0;
  for (const v of active.values()) n += v;
  for (const v of reserved.values()) n += v;
  return n;
}

export function createAdmissionApi({ core }) {
  const ctx = {
    db: core.db,
    now: core.now,
    liveAttempt: (id) => admissionLiveAttempt(ctx, id),
    attemptCount: (id) => attemptCount(ctx, id),
    endAttempts: (ids, at) => endAttempts(ctx, ids, at),
    rowById: (id) => admissionRow(ctx, id),
  };
  const wake = createAdmissionWakeApi(ctx);
  return {
    enqueue: (opts = {}) => enqueue(ctx, opts),
    live: (itemId, harness) => admissionLive(ctx, itemId, harness),
    get: (id) => admissionRow(ctx, id),
    queued: (harness, at, limit = null) => queued(ctx, harness, at, limit),
    offers: (harness) => offers(ctx, harness),
    markOffered: (id, at, opts = {}) => markOffered(ctx, id, at, opts),
    fail: (id, at) => fail(ctx, id, at),
    requeue: (id, at) => requeue(ctx, id, at),
    activate: (itemId, harness, at) => activate(ctx, itemId, harness, at),
    release: (itemId, status, at, exceptEventId = null) => release(ctx, itemId, status, at, exceptEventId),
    expire: (opts = {}) => wake.expire(opts),
    acceptWake: (opts = {}) => wake.acceptWake(opts),
    resetOffers: (at) => resetOffers(ctx, at),
    lastEventId: () => lastEventId(ctx),
    setParentCursor: (itemId, at) => setParentCursor(ctx, itemId, at),
    slots: () => slots(ctx),
    slotCount: (harness) => slotCount(ctx, harness), globalSlotCount: () => globalSlotCount(ctx),
  };
}
