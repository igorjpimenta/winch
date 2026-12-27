// Durable dispatch events: one immutable row per admission attempt. Delivery
// rows point at this event, so a retry keeps the same identity even when the
// admission attempt is re-queued.

function dispatchIdFor(admissionId, attemptNo) {
  return `${admissionId}:${attemptNo}`;
}

function dispatchEnsure(ctx, { admissionId, attemptNo, itemId, sourceEventId = null, payload = {}, at = ctx.now() }) {
  const id = dispatchIdFor(admissionId, attemptNo);
  ctx.db.prepare(`
    INSERT INTO dispatch_events(id, admission_id, attempt_no, item_id, source_event_id, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(admission_id, attempt_no) DO NOTHING
  `).run(id, admissionId, attemptNo, itemId, sourceEventId, ctx.jsonOut(payload), at);
  return dispatchGet(ctx, { admissionId, attemptNo });
}

function dispatchGet(ctx, { admissionId, attemptNo }) {
  const row = ctx.db.prepare(`
    SELECT * FROM dispatch_events WHERE admission_id=? AND attempt_no=?
  `).get(admissionId, attemptNo);
  return row ? { ...row, payload_json: ctx.jsonIn(row.payload_json) ?? {} } : null;
}

function dispatchMarkPublished(ctx, { admissionId, attemptNo, at = ctx.now() }) {
  ctx.db.prepare(`
    UPDATE dispatch_events SET published_at=COALESCE(published_at, ?)
     WHERE admission_id=? AND attempt_no=?
  `).run(at, admissionId, attemptNo);
  return dispatchGet(ctx, { admissionId, attemptNo });
}

export function createDispatchEventApi({ core }) {
  const ctx = { db: core.db, now: core.now, jsonIn: core.jsonIn, jsonOut: core.jsonOut };
  return {
    ensure: (opts = {}) => dispatchEnsure(ctx, opts),
    get: (opts) => dispatchGet(ctx, opts),
    markPublished: (opts = {}) => dispatchMarkPublished(ctx, opts),
  };
}
