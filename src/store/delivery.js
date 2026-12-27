// Per-consumer delivery ledger. One row per admission attempt × consumer; the
// relay retries each row independently, so one failed endpoint cannot hide
// behind another endpoint's 2xx.

function deliveryRow(ctx, id) {
  return ctx.db.prepare("SELECT * FROM webhook_deliveries WHERE id=?").get(id) ?? null;
}

function deliveryEnsure(ctx, { admissionId, attemptNo, consumerId, eventId = null, at = ctx.now() }) {
  ctx.db.prepare(`
    INSERT INTO webhook_deliveries(admission_id, attempt_no, event_id, consumer_id, status, attempts,
                                    next_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)
    ON CONFLICT(admission_id, attempt_no, consumer_id) DO UPDATE SET
      event_id=COALESCE(webhook_deliveries.event_id, excluded.event_id)
  `).run(admissionId, attemptNo, eventId, consumerId, at, at, at);
  return ctx.db.prepare(`
    SELECT * FROM webhook_deliveries
     WHERE admission_id=? AND attempt_no=? AND consumer_id=?
  `).get(admissionId, attemptNo, consumerId) ?? null;
}

function deliveryList(ctx, { admissionId = null, attemptNo = null, consumerId = null, status = null, dueAt = null, limit = null } = {}) {
  const where = [];
  const args = [];
  if (admissionId !== null && admissionId !== undefined) { where.push("admission_id=?"); args.push(admissionId); }
  if (attemptNo !== null && attemptNo !== undefined) { where.push("attempt_no=?"); args.push(attemptNo); }
  if (consumerId !== null && consumerId !== undefined) { where.push("consumer_id=?"); args.push(consumerId); }
  if (status !== null && status !== undefined) { where.push("status=?"); args.push(status); }
  if (dueAt !== null && dueAt !== undefined) { where.push("next_at<=?"); args.push(dueAt); }
  const sql = `SELECT * FROM webhook_deliveries${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
               ORDER BY next_at ASC, id ASC${limit ? " LIMIT ?" : ""}`;
  return limit ? ctx.db.prepare(sql).all(...args, limit) : ctx.db.prepare(sql).all(...args);
}

function deliveryDue(ctx, { at = ctx.now(), limit = 50 } = {}) {
  return deliveryList(ctx, { status: "pending", dueAt: at, limit });
}

function deliveryClaimDue(ctx, { at = ctx.now(), limit = 50, admissionId = null } = {}) {
  const rows = admissionId
    ? ctx.db.prepare(`
        SELECT * FROM webhook_deliveries
         WHERE status='pending' AND next_at<=? AND admission_id=?
         ORDER BY next_at ASC, id ASC LIMIT ?
      `).all(at, admissionId, limit)
    : ctx.db.prepare(`
        SELECT * FROM webhook_deliveries
         WHERE status='pending' AND next_at<=?
         ORDER BY next_at ASC, id ASC LIMIT ?
      `).all(at, limit);
  const mark = ctx.db.prepare("UPDATE webhook_deliveries SET status='delivering', updated_at=? WHERE id=? AND status='pending'");
  return rows.filter((row) => mark.run(at, row.id).changes > 0)
    .map((row) => ({ ...row, status: "delivering", updated_at: at }));
}

function deliveryReleaseStale(ctx, { before, at = ctx.now() } = {}) {
  return ctx.db.prepare(`
    UPDATE webhook_deliveries SET status='pending', next_at=?, updated_at=?
     WHERE status='delivering' AND updated_at < ?
  `).run(at, at, before).changes;
}

// A hand-off left unsettled past its lease is not running: nobody will
// settle it, and leaving it 'delivered' makes the log claim live children.
function deliverySettleOrphans(ctx, { before, at = ctx.now() } = {}) {
  return ctx.db.prepare(`
    UPDATE webhook_deliveries SET status='dead', settled_at=?, updated_at=?
     WHERE status='delivered' AND settled_at IS NULL AND delivered_at < ?
  `).run(at, at, before).changes;
}

function deliveryRecordAttempt(ctx, { deliveryId, attemptNo, status, responseStatus = null, error = null, at = ctx.now() }) {
  ctx.db.prepare(`
    INSERT INTO webhook_delivery_attempts(delivery_id, attempt_no, status, response_status, error, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(deliveryId, attemptNo, status, responseStatus, error === null || error === undefined ? null : String(error), at);
}

function deliveryPendingForAttempt(ctx, admissionId, attemptNo) {
  return deliveryList(ctx, { admissionId, attemptNo, status: "pending" });
}

function deliveryAllForAttempt(ctx, admissionId, attemptNo) {
  return deliveryList(ctx, { admissionId, attemptNo });
}

function deliveryMarkDelivered(ctx, id, { status = 202, at = ctx.now() } = {}) {
  ctx.db.prepare(`
    UPDATE webhook_deliveries
       SET status='delivered', attempts=attempts+1, last_status=?, last_error=NULL,
           delivered_at=?, updated_at=?
     WHERE id=?
  `).run(status, at, at, id);
  return deliveryRow(ctx, id);
}

// Marks a delivery as a running child without counting an HTTP attempt —
// recover hands these rows to the receiver over its response, not the wire.
function deliveryMarkRunning(ctx, { admissionId, attemptNo, consumerId, at = ctx.now() }) {
  const row = deliveryEnsure(ctx, { admissionId, attemptNo, consumerId, at });
  ctx.db.prepare(`
    UPDATE webhook_deliveries
       SET status='delivered', delivered_at=?, settled_at=NULL, updated_at=?
     WHERE id=? AND status NOT IN ('dead','cancelled')
  `).run(at, at, row.id);
  return deliveryRow(ctx, row.id);
}

// The receiver reports a child exit; only a delivered row can settle, so a
// late or duplicated settle cannot disturb a fresh attempt. Returns the
// number of rows settled (0 means nothing was running for that key).
function deliverySettle(ctx, { admissionId, attemptNo = null, consumerId = null, at = ctx.now() }) {
  const where = ["status='delivered'", "admission_id=?"];
  const args = [admissionId];
  if (attemptNo !== null && attemptNo !== undefined) { where.push("attempt_no=?"); args.push(attemptNo); }
  if (consumerId !== null && consumerId !== undefined) { where.push("consumer_id=?"); args.push(consumerId); }
  return ctx.db.prepare(`
    UPDATE webhook_deliveries SET settled_at=?, updated_at=?
     WHERE ${where.join(" AND ")}
  `).run(at, at, ...args).changes;
}

// Running = delivered, not yet settled, within the settle lease. The lease
// is what frees the window when a receiver dies without settling; a live
// child re-marks its row on every redundant wake, refreshing it.
function deliveryLiveItemIds(ctx, { after = 0 } = {}) {
  return ctx.db.prepare(`
    SELECT DISTINCT q.item_id FROM webhook_deliveries d
      JOIN admission_queue q ON q.id=d.admission_id
     WHERE d.status='delivered' AND d.settled_at IS NULL AND d.delivered_at >= ?
  `).all(after).map((r) => r.item_id);
}

function deliveryRunningCount(ctx, consumerId, { after = 0 } = {}) {
  return ctx.db.prepare(`
    SELECT COUNT(DISTINCT admission_id) AS n FROM webhook_deliveries
     WHERE consumer_id=? AND status='delivered' AND settled_at IS NULL AND delivered_at >= ?
  `).get(consumerId, after).n;
}

function deliveryRunningAdmissionIds(ctx, { consumerId = null, after = 0 } = {}) {
  const where = ["status='delivered'", "settled_at IS NULL", "delivered_at >= ?"];
  const args = [after];
  if (consumerId !== null && consumerId !== undefined) { where.push("consumer_id=?"); args.push(consumerId); }
  return new Set(ctx.db.prepare(`
    SELECT DISTINCT admission_id FROM webhook_deliveries WHERE ${where.join(" AND ")}
  `).all(...args).map((r) => r.admission_id));
}

function deliveryIsRunning(ctx, admissionId, { consumerId = null, after = 0 } = {}) {
  const where = ["admission_id=?", "status='delivered'", "settled_at IS NULL", "delivered_at >= ?"];
  const args = [admissionId, after];
  if (consumerId !== null && consumerId !== undefined) { where.push("consumer_id=?"); args.push(consumerId); }
  const hit = ctx.db.prepare(`SELECT 1 FROM webhook_deliveries WHERE ${where.join(" AND ")} LIMIT 1`).get(...args);
  return hit !== null && hit !== undefined;
}

// Puts a claimed row back without counting an attempt: a delivery held by
// the wake window was never actually posted.
function deliveryDefer(ctx, id, { nextAt, at = ctx.now() } = {}) {
  ctx.db.prepare(`
    UPDATE webhook_deliveries SET status='pending', next_at=?, updated_at=?
     WHERE id=? AND status='delivering'
  `).run(nextAt, at, id);
  return deliveryRow(ctx, id);
}

function deliveryMarkRetry(ctx, id, { status = null, error = null, nextAt, at = ctx.now() } = {}) {
  ctx.db.prepare(`
    UPDATE webhook_deliveries
       SET status='pending', attempts=attempts+1, last_status=?, last_error=?,
           next_at=?, updated_at=?
     WHERE id=?
  `).run(status, error === null || error === undefined ? null : String(error), nextAt, at, id);
  return deliveryRow(ctx, id);
}

function deliveryMarkDead(ctx, id, { status = null, error = null, at = ctx.now() } = {}) {
  ctx.db.prepare(`
    UPDATE webhook_deliveries
       SET status='dead', attempts=attempts+1, last_status=?, last_error=?,
           dead_at=?, updated_at=?
     WHERE id=?
  `).run(status, error === null || error === undefined ? null : String(error), at, at, id);
  return deliveryRow(ctx, id);
}

function deliveryCancelForAttempt(ctx, admissionId, attemptNo, { at = ctx.now() } = {}) {
  ctx.db.prepare(`
    UPDATE webhook_deliveries
       SET status='cancelled', updated_at=?
     WHERE admission_id=? AND attempt_no=? AND status IN ('pending','delivering')
  `).run(at, admissionId, attemptNo);
}

function deliveryResetForConsumer(ctx, admissionId, attemptNo, consumerId, { at = ctx.now() } = {}) {
  ctx.db.prepare(`
    UPDATE webhook_deliveries
       SET status='pending', next_at=?, delivered_at=NULL, settled_at=NULL, dead_at=NULL, updated_at=?
     WHERE admission_id=? AND attempt_no=? AND consumer_id=?
  `).run(at, at, admissionId, attemptNo, consumerId);
  return ctx.db.prepare(`
    SELECT * FROM webhook_deliveries
     WHERE admission_id=? AND attempt_no=? AND consumer_id=?
  `).get(admissionId, attemptNo, consumerId) ?? null;
}

export function createDeliveryApi({ core }) {
  const ctx = { db: core.db, now: core.now };
  return {
    ensure: (opts = {}) => deliveryEnsure(ctx, opts),
    list: (opts = {}) => deliveryList(ctx, opts),
    due: (at, limit = 50) => deliveryDue(ctx, { at, limit }),
    claimDue: (opts = {}) => deliveryClaimDue(ctx, opts),
    releaseStale: (opts = {}) => deliveryReleaseStale(ctx, opts),
    settleOrphans: (opts = {}) => deliverySettleOrphans(ctx, opts),
    recordAttempt: (opts = {}) => deliveryRecordAttempt(ctx, opts),
    pendingForAttempt: (admissionId, attemptNo) => deliveryPendingForAttempt(ctx, admissionId, attemptNo),
    allForAttempt: (admissionId, attemptNo) => deliveryAllForAttempt(ctx, admissionId, attemptNo),
    get: (id) => deliveryRow(ctx, id),
    markDelivered: (id, opts = {}) => deliveryMarkDelivered(ctx, id, opts),
    markRunning: (opts = {}) => deliveryMarkRunning(ctx, opts),
    settle: (opts = {}) => deliverySettle(ctx, opts),
    liveItemIds: (opts = {}) => deliveryLiveItemIds(ctx, opts),
    runningCount: (consumerId, opts = {}) => deliveryRunningCount(ctx, consumerId, opts),
    runningAdmissionIds: (opts = {}) => deliveryRunningAdmissionIds(ctx, opts),
    isRunning: (admissionId, opts = {}) => deliveryIsRunning(ctx, admissionId, opts),
    defer: (id, opts = {}) => deliveryDefer(ctx, id, opts),
    markRetry: (id, opts = {}) => deliveryMarkRetry(ctx, id, opts),
    markDead: (id, opts = {}) => deliveryMarkDead(ctx, id, opts),
    cancelForAttempt: (admissionId, attemptNo, opts = {}) => deliveryCancelForAttempt(ctx, admissionId, attemptNo, opts),
    resetForConsumer: (a, b, c, opts = {}) => deliveryResetForConsumer(ctx, a, b, c, opts),
  };
}
