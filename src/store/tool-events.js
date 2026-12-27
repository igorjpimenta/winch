// tool-events.js — audit rows for external CLI tools invoked by agents.
//
// One row per hook report. The row carries the identity triple denormalized
// so it survives session deletion, and links item/session/attempt when the
// session is already bound. Unbound sessions still record their invocation.

function toolRecord(ctx, {
  itemId = null, sessionId = null, attemptId = null,
  harness, agent, session, tool, command, callRef = null,
  source = "hook", at = null,
}) {
  if (!harness || !agent || !session || !tool || !command) return null;
  const r = ctx.db.prepare(`
    INSERT OR IGNORE INTO tool_events(
      item_id, session_id, attempt_id, harness, agent_id, external_session_id,
      tool, command, call_ref, source, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    itemId, sessionId, attemptId, harness, agent, session,
    tool, command, callRef, source ?? "hook", at ?? ctx.now(),
  );
  return r.changes ? Number(r.lastInsertRowid) : null;
}

function toolWhereClause({ itemId, harness, agent, session, tool, since } = {}) {
  const where = [];
  const args = [];
  if (itemId) { where.push("item_id=?"); args.push(itemId); }
  if (harness) { where.push("harness=?"); args.push(harness); }
  if (agent) { where.push("agent_id=?"); args.push(agent); }
  if (session) { where.push("external_session_id=?"); args.push(session); }
  if (tool) { where.push("tool=?"); args.push(tool); }
  if (since) { where.push("created_at>=?"); args.push(since); }
  return { where, args };
}

function toolList(ctx, opts = {}) {
  const { where, args } = toolWhereClause(opts);
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 200;
  const sql = `SELECT * FROM tool_events
                ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                ORDER BY id DESC LIMIT ?`;
  return ctx.db.prepare(sql).all(...args, limit).map((r) => ({
    id: r.id,
    itemId: r.item_id,
    sessionId: r.session_id,
    attemptId: r.attempt_id,
    harness: r.harness,
    agentId: r.agent_id,
    externalSessionId: r.external_session_id,
    tool: r.tool,
    command: r.command,
    callRef: r.call_ref,
    source: r.source,
    at: r.created_at,
  }));
}

export function createToolEventApi({ core }) {
  const ctx = { db: core.db, now: core.now };
  return {
    record: (opts = {}) => toolRecord(ctx, opts),
    list: (opts = {}) => toolList(ctx, opts),
  };
}
