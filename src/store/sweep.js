// Lease sweeper and gate-age reminders. Both are watcher-driven ticks over
// attempts/item_events; neither spawns work.

function blockMaxedTask(ctx, e, at) {
  ctx.db.exec("BEGIN IMMEDIATE");
  try {
    const fromStatus = ctx.apis.task.get(e.item_id)?.status ?? "ready";
    const r = ctx.db.prepare("UPDATE item_state SET status='blocked', updated_at=? WHERE item_id=? AND status IN ('ready','backlog')")
      .run(at, e.item_id);
    if (r.changes > 0) {
      ctx.core.appendEvent({
        itemId: e.item_id, fromStatus, toStatus: "blocked", kind: "task.blocked",
        actor: "sweeper", note: "blocked: max attempts", at,
      });
    }
    ctx.db.exec("COMMIT");
  } catch (err) {
    ctx.db.exec("ROLLBACK");
    throw err;
  }
}

function sweepExpired(ctx, { now: at = Date.now() } = {}) {
  const expired = ctx.db.prepare(`
    SELECT a.id, a.item_id, a.attempt_no FROM attempts a
      JOIN item_state s ON s.item_id=a.item_id
     WHERE a.ended_at IS NULL AND s.status='in_progress' AND a.expires_at < ?
  `).all(at);
  const swept = [];
  for (const e of expired) {
    const task = ctx.apis.task.release(e.item_id, "sweeper", at);
    if (!task) continue;
    if (e.attempt_no >= ctx.core.cfg.maxAttempts) {
      blockMaxedTask(ctx, e, at);
      swept.push(ctx.apis.task.get(e.item_id));
    } else {
      swept.push(task);
    }
  }
  return swept;
}

function writeGateWait(ctx, g, level, opened, at) {
  const { ms, label } = level;
  if (at - opened < ms) return null;
  const note = `gate waiting: ${label} unanswered`;
  const dup = ctx.db.prepare("SELECT 1 FROM item_events WHERE item_id=? AND note=? AND created_at>? LIMIT 1")
    .get(g.id, note, opened);
  if (dup) return;
  const eventId = ctx.core.appendEvent({
    itemId: g.id, fromStatus: "blocked", toStatus: "blocked", kind: "gate.waiting",
    actor: "watcher", note, at,
  });
  return { taskId: g.id, label, eventId };
}

function recordGateWaits(ctx, { now: at = Date.now(), levels = null } = {}) {
  const lv = levels ?? ctx.core.cfg.gateWaitLevels;
  const gates = ctx.db.prepare(`
    SELECT s.item_id AS id, a.gate_record_json, a.ended_at
      FROM item_state s
      JOIN attempts a ON a.id = (
        SELECT a2.id FROM attempts a2
         WHERE a2.item_id=s.item_id AND a2.gate_record_json IS NOT NULL
         ORDER BY a2.attempt_no DESC LIMIT 1
      )
     WHERE s.status='blocked' AND s.deleted_at IS NULL
  `).all();
  const written = [];
  for (const g of gates) {
    const gate = ctx.core.jsonIn(g.gate_record_json) ?? {};
    const opened = gate.openedAt ?? g.ended_at;
    if (opened === null || opened === undefined) continue;
    for (const level of lv) {
      const entry = writeGateWait(ctx, g, level, opened, at);
      if (entry) written.push(entry);
    }
  }
  return written;
}

export function createSweepMethods({ core, apis }) {
  const ctx = { db: core.db, core, apis };
  return {
    sweepExpired: (opts = {}) => sweepExpired(ctx, opts),
    recordGateWaits: (opts = {}) => recordGateWaits(ctx, opts),
  };
}
