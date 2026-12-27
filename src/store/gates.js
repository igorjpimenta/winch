// Human gates: open a gate while a task is ready/in_progress, and resolve it
// back to ready. Open ends any live attempt as `gated`; resolve keeps the
// assignment, so the same worker is the one that can claim it again.

function openGateAttempt(ctx, id, opts, t, gateRecord) {
  const s = ctx.core.ensureSession({
    harness: opts.harness ?? opts.parsed?.harness ?? "system",
    agentId: opts.actor,
    externalSessionId: opts.session ?? opts.parsed?.session ?? `gate-${id}`,
    itemId: id,
    kind: "system",
  });
  ctx.core.createAttempt({ itemId: id, sessionId: s.id, status: "gated", claimedAt: t, endedAt: t, leaseSeconds: ctx.core.cfg.leaseSeconds, gateRecord });
}

function openGateTxn(ctx, id, opts, existing, t) {
  const { db, liveAttempt, endAttempt, appendEvent } = ctx.core;
  const { gateType, reason, actor } = opts;
  db.exec("BEGIN IMMEDIATE");
  try {
    const live = liveAttempt(id);
    const gateRecord = { type: gateType, reason: reason ?? null, actor, openedAt: t };
    if (live) {
      endAttempt(live.id, { status: "gated", endedAt: t, gateRecord });
    } else {
      openGateAttempt(ctx, id, opts, t, gateRecord);
    }
    db.prepare(`
      UPDATE item_state SET revision=revision+1, status='blocked', updated_at=? WHERE item_id=?
    `).run(t, id);
    appendEvent({
      itemId: id, fromStatus: existing.status, toStatus: "blocked", kind: "gate.opened",
      actor, note: `gate open: ${gateType}${reason ? ` — ${reason}` : ""}`, at: t,
    });
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function openGate(ctx, { id, gateType, reason, actor = "system", harness = null, session = null }) {
  const existing = ctx.apis.task.get(id);
  if (!existing || (existing.status !== "ready" && existing.status !== "in_progress")) return null;
  const t = ctx.core.now();
  const parsed = ctx.core.splitSessionKey(session);
  openGateTxn(ctx, id, { gateType, reason, actor, harness, session, parsed }, existing, t);
  return ctx.apis.task.get(id);
}

function resumeGateSession(ctx, id, { actor, harness, session, parsed }) {
  if (!harness && !parsed) return null;
  const s = ctx.core.ensureSession({
    harness: harness ?? parsed.harness,
    agentId: actor,
    externalSessionId: session ?? parsed.session,
    itemId: id,
    kind: "system",
  });
  return s.id;
}

function resumeGateTxn(ctx, id, { status, state, sessionId }, actor, t) {
  const { db, appendEvent } = ctx.core;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`
      UPDATE item_state SET revision=revision+1, status=?, state_json=?, updated_at=?
       WHERE item_id=?
    `).run(status, JSON.stringify(state), t, id);
    appendEvent({
      itemId: id, sessionId, fromStatus: "blocked", toStatus: status,
      kind: "gate.resolved", actor, note: "gate resume", at: t,
    });
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function resumeGate(ctx, { id, actor = "operator", harness = null, session = null }) {
  const existing = ctx.apis.task.get(id);
  if (!existing || existing.status !== "blocked") return null;
  const status = existing.assignee_harness && existing.assignee_agent ? "ready" : "backlog";
  const state = { ...(existing.state_json ?? {}) };
  delete state.wait;
  const t = ctx.core.now();
  const parsed = ctx.core.splitSessionKey(session);
  const sessionId = resumeGateSession(ctx, id, { actor, harness, session, parsed });
  resumeGateTxn(ctx, id, { status, state, sessionId }, actor, t);
  return ctx.apis.task.get(id);
}

export function createGateMethods({ core, apis }) {
  const ctx = { core, apis };
  return {
    openGate: (opts = {}) => openGate(ctx, opts),
    resumeGate: (opts = {}) => resumeGate(ctx, opts),
  };
}
