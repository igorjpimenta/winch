// Wake expiry and lease acceptance, extracted from admission.js so both files
// stay within the repo's size gates. `createAdmissionWakeApi` receives the
// admission context (db, now, and the admission.js helpers it reuses).

function expireRow(ctx, row, { at, maxAttempts }) {
  const { db, attemptCount } = ctx;
  db.prepare("UPDATE admission_attempts SET ended_at=? WHERE admission_id=? AND attempt_no=?")
    .run(at, row.id, row.attempt_no);
  // Planner wakes have no task CAS. Once a planner has accepted the wake
  // lease they are one-shot; an unaccepted offer must retry, or a 202 from
  // a receiver that never spawned a session would silently lose the wake.
  const planner = row.kind === "story" || row.kind === "append" || row.kind === "review";
  if (planner && row.accepted_at !== null && row.accepted_at !== undefined) {
    db.prepare("UPDATE admission_queue SET status='done', ended_at=? WHERE id=?").run(at, row.id);
    return;
  }
  const attempts = attemptCount(row.id);
  db.prepare("UPDATE admission_queue SET status='expired', ended_at=? WHERE id=?")
    .run(attempts >= maxAttempts ? at : null, row.id);
}

function requeueExpired(ctx, at, { baseBackoffMs, maxBackoffMs }) {
  const expired = ctx.db.prepare(`
    SELECT q.id, COUNT(a.attempt_no) AS attempts, MAX(a.ended_at) AS last_ended
      FROM admission_queue q
      JOIN admission_attempts a ON a.admission_id=q.id
     WHERE q.status='expired' AND q.ended_at IS NULL
     GROUP BY q.id
  `).all();
  for (const row of expired) {
    const attempts = row.attempts || 1;
    const backoff = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.max(0, attempts - 1));
    if ((row.last_ended ?? 0) + backoff <= at) {
      ctx.db.prepare("UPDATE admission_queue SET status='queued' WHERE id=? AND status='expired'").run(row.id);
    }
  }
}

function expire(ctx, { at = ctx.now(), offerMs, baseBackoffMs, maxBackoffMs, maxAttempts } = {}) {
  const rows = ctx.db.prepare(`
    SELECT q.id, q.kind, q.status, a.attempt_no, a.offered_at, a.accepted_at
      FROM admission_queue q
      JOIN admission_attempts a ON a.admission_id=q.id AND a.ended_at IS NULL
     WHERE q.status IN ('offered','accepted') AND q.ended_at IS NULL
       AND COALESCE(a.accepted_at, a.offered_at) + ? < ?
  `).all(offerMs, at);
  for (const row of rows) expireRow(ctx, row, { at, maxAttempts });
  requeueExpired(ctx, at, { baseBackoffMs, maxBackoffMs });
}

function acceptWakeCheck(row, attempt, attemptNo, consumerId, leaseEpoch) {
  if (!row || !attempt || attempt.attempt_no !== attemptNo) return { error: "not_live" };
  if (row.kind !== "story" && row.kind !== "append" && row.kind !== "review") return { error: "wrong_kind" };
  if (attempt.active_consumer_id && attempt.active_consumer_id !== consumerId) return { error: "stale_lease" };
  const currentEpoch = attempt.lease_epoch ?? 0;
  if (!Number.isInteger(leaseEpoch) || leaseEpoch !== currentEpoch) return { error: "stale_lease" };
  return { currentEpoch, nextEpoch: currentEpoch === 0 ? 1 : currentEpoch };
}

function acceptWake(ctx, { id, attemptNo, consumerId, leaseEpoch = null, leaseMs = 90000, at = ctx.now() } = {}) {
  if (!id || !consumerId || !Number.isInteger(attemptNo)) return { error: "bad_request" };
  const { db, liveAttempt } = ctx;
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(`
      SELECT * FROM admission_queue WHERE id=? AND ended_at IS NULL
    `).get(id);
    const attempt = row ? liveAttempt(id) : null;
    const check = acceptWakeCheck(row, attempt, attemptNo, consumerId, leaseEpoch);
    if (check.error) {
      db.exec("ROLLBACK");
      return { error: check.error };
    }
    db.prepare(`
      UPDATE admission_attempts
         SET active_consumer_id=?, lease_epoch=?, lease_until=?, accepted_at=?
       WHERE admission_id=? AND attempt_no=? AND ended_at IS NULL
    `).run(consumerId, check.nextEpoch, at + leaseMs, at, id, attemptNo);
    db.prepare("UPDATE admission_queue SET status='accepted' WHERE id=? AND status IN ('offered','accepted')").run(id);
    db.exec("COMMIT");
    return {
      admissionId: id, attemptNo, consumerId, leaseEpoch: check.nextEpoch,
      leaseUntil: at + leaseMs, acceptedAt: at,
    };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function createAdmissionWakeApi(ctx) {
  return {
    expire: (opts = {}) => expire(ctx, opts),
    acceptWake: (opts = {}) => acceptWake(ctx, opts),
  };
}
