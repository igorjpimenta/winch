// Resume deliveries: the server's record of handing an in_progress attempt to
// a consumer. A resume is handed once per attempt per consumer until its lease
// expires or the receiver reports the child's exit, exactly like a wake.

function resumeRow(ctx, itemId, attemptKey, consumerId) {
  return ctx.db.prepare(`
    SELECT * FROM resume_deliveries WHERE item_id=? AND attempt_key=? AND consumer_id=?
  `).get(itemId, attemptKey, consumerId) ?? null;
}

function resumeEnsure(ctx, { itemId, attemptKey, attemptNo = null, consumerId, at = ctx.now() }) {
  const existing = resumeRow(ctx, itemId, attemptKey, consumerId);
  if (existing) return existing;
  ctx.db.prepare(`
    INSERT INTO resume_deliveries(item_id, attempt_no, attempt_key, consumer_id, handed_at, settled_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(itemId, attemptNo, attemptKey, consumerId, at, at, at);
  return resumeRow(ctx, itemId, attemptKey, consumerId);
}

function resumeHand(ctx, { itemId, attemptKey, attemptNo = null, consumerId, at = ctx.now() }) {
  resumeEnsure(ctx, { itemId, attemptKey, attemptNo, consumerId, at });
  ctx.db.prepare(`
    UPDATE resume_deliveries
       SET handed_at=?, settled_at=NULL, attempt_no=?, updated_at=?
     WHERE item_id=? AND attempt_key=? AND consumer_id=?
  `).run(at, attemptNo, at, itemId, attemptKey, consumerId);
  return resumeRow(ctx, itemId, attemptKey, consumerId);
}

function resumeSettle(ctx, { itemId, attemptKey = null, consumerId = null, at = ctx.now() }) {
  const where = ["item_id=?", "settled_at IS NULL"];
  const args = [itemId];
  if (attemptKey !== null && attemptKey !== undefined) { where.push("attempt_key=?"); args.push(attemptKey); }
  if (consumerId !== null && consumerId !== undefined) { where.push("consumer_id=?"); args.push(consumerId); }
  return ctx.db.prepare(`
    UPDATE resume_deliveries SET settled_at=?, updated_at=? WHERE ${where.join(" AND ")}
  `).run(at, at, ...args).changes;
}

function resumeIsRunning(ctx, itemId, { attemptKey = null, consumerId = null, after = 0 } = {}) {
  const where = ["item_id=?", "settled_at IS NULL", "handed_at >= ?"];
  const args = [itemId, after];
  if (attemptKey !== null && attemptKey !== undefined) { where.push("attempt_key=?"); args.push(attemptKey); }
  if (consumerId !== null && consumerId !== undefined) { where.push("consumer_id=?"); args.push(consumerId); }
  return Boolean(ctx.db.prepare(`SELECT 1 FROM resume_deliveries WHERE ${where.join(" AND ")} LIMIT 1`).get(...args));
}

function resumePrune(ctx, { at = ctx.now(), keepMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  const stale = ctx.db.prepare(`
    DELETE FROM resume_deliveries
     WHERE (settled_at IS NULL
            AND item_id NOT IN (SELECT item_id FROM item_state WHERE status='in_progress'))
        OR handed_at < ?
  `).run(at - keepMs).changes;
  return stale;
}

// Rows for the dispatch recover path: in-progress items for one harness with
// their live attempt and session joined, before recover maps them onto its
// resume/attempt shape.
function resumeRows(ctx, { harness, consumerId }) {
  return ctx.db.prepare(`
    SELECT s.item_id, s.assignee_agent, s.assignee_harness,
           a.id AS attempt_id, a.attempt_no, a.claimed_at, a.heartbeat_at, a.expires_at,
           a.lease_epoch, a.owner_instance,
           ws.id AS session_id, ws.external_session_id, ws.session_key,
           a.consumer_id AS consumer_id
      FROM item_state s
      LEFT JOIN attempts a ON a.item_id=s.item_id AND a.ended_at IS NULL
      LEFT JOIN work_sessions ws ON ws.id=a.session_id
     WHERE s.status='in_progress' AND s.deleted_at IS NULL AND s.assignee_harness=?
       AND (? IS NULL OR a.consumer_id = ?)
     ORDER BY a.claimed_at ASC, s.updated_at ASC
  `).all(harness, consumerId, consumerId);
}

function resumeRunningCount(ctx, consumerId, { after = 0 } = {}) {
  return ctx.db.prepare(`
    SELECT COUNT(DISTINCT item_id || '/' || attempt_key) AS n FROM resume_deliveries
     WHERE consumer_id=? AND settled_at IS NULL AND handed_at >= ?
  `).get(consumerId, after).n;
}

export function createResumeApi({ core }) {
  const ctx = { db: core.db, now: core.now };
  return {
    ensure: (opts = {}) => resumeEnsure(ctx, opts),
    hand: (opts = {}) => resumeHand(ctx, opts),
    settle: (opts = {}) => resumeSettle(ctx, opts),
    isRunning: (itemId, opts = {}) => resumeIsRunning(ctx, itemId, opts),
    prune: (opts = {}) => resumePrune(ctx, opts),
    rows: (opts = {}) => resumeRows(ctx, opts),
    runningCount: (consumerId, opts = {}) => resumeRunningCount(ctx, consumerId, opts),
  };
}
