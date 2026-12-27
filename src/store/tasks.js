// Task facade: the tool-facing task methods plus the state transition that
// ends/creates an attempt and then writes the item event.

import { depsResolved } from "./deps/policy.js";
import { TASK_STATUSES } from "./schema.js";

function taskCreate(ctx, { storyId, title, description, status, executionKind, executionArgs, tags, capabilities, assigned, assigneeHarness, id, childKey, visitSeq, state }) {
  const parent = ctx.apis.item.get(storyId, { includeDeleted: true });
  if (!parent) throw new Error(`story not found: ${storyId}`);
  if (parent.kind !== "story" && parent.kind !== "task") throw new Error(`task parent must be a story or task: ${storyId}`);
  return ctx.apis.item.create({
    id, kind: "task", parentId: storyId, childKey, visitSeq, title, description,
    status, executionKind: executionKind ?? "manual",
    executionArgs, tags, state,
    capabilities,
    assigneeAgent: assigned ?? null,
    assigneeHarness: assigned ? assigneeHarness : null,
    emit: true, note: "task created",
  });
}

function taskGet(ctx, id) {
  const row = ctx.apis.item.get(id);
  return row?.kind === "task" ? row : null;
}

function taskList(ctx, { storyId, status, assigned, assignedHarness } = {}) {
  return ctx.apis.item.list({ kind: "task", parentId: storyId, status, assigned, assignedHarness });
}

function taskUpdatePrep(ctx, id, patch) {
  const { now, splitSessionKey, ensureSession } = ctx.core;
  const existing = taskGet(ctx, id);
  if (!existing) throw new Error(`task not found: ${id}`);
  if (patch.status && !TASK_STATUSES.includes(patch.status)) throw new Error(`invalid task status: ${patch.status}`);
  const t = patch.updatedAt ?? now();
  const nextStatus = patch.status ?? existing.status;
  const enteringGate = nextStatus === "blocked" && existing.status !== "blocked";
  const leavingBlocked = existing.status === "blocked" && nextStatus !== "blocked";
  const gateType = patch.gateType !== undefined ? patch.gateType : (enteringGate ? existing.gate_type : null);
  const resultSummary = patch.result_summary !== undefined ? patch.result_summary : undefined;
  const hasSession = patch.sessionKey || patch.harness || patch.session;
  const parsed = splitSessionKey(patch.sessionKey);
  let sessionId = patch.sessionId ?? null;
  if (!sessionId && hasSession) {
    const session = ensureSession({
      harness: patch.harness ?? parsed?.harness ?? "system",
      agentId: patch.agentId ?? patch.actor ?? existing.assignee_agent ?? "system",
      externalSessionId: patch.session ?? parsed?.session ?? "system",
      itemId: id,
    });
    sessionId = session.id;
  }
  return { existing, t, nextStatus, enteringGate, leavingBlocked, gateType, resultSummary, sessionId };
}

function taskAttemptWrite(ctx, id, patch, prep) {
  const { db, cfg, systemSession, liveAttempt, endAttempt, createAttempt, ITEM_TERMINAL } = ctx.core;
  const { existing, t, nextStatus, enteringGate, leavingBlocked, gateType, resultSummary } = prep;
  db.exec("BEGIN IMMEDIATE");
  try {
    const live = liveAttempt(id);
    if (enteringGate) {
      const gateRecord = gateType ? { type: gateType, reason: patch.note ?? null, actor: patch.actor ?? null, openedAt: t } : null;
      if (live) {
        endAttempt(live.id, { status: gateRecord ? "gated" : "released", endedAt: t, gateRecord });
      } else if (gateRecord) {
        const session = prep.sessionId ? { id: prep.sessionId } : systemSession(id);
        createAttempt({ itemId: id, sessionId: session.id, status: "gated", claimedAt: t, endedAt: t, leaseSeconds: cfg.leaseSeconds, gateRecord });
      }
    } else if (live && (ITEM_TERMINAL.has(nextStatus) || nextStatus === "ready" || leavingBlocked)) {
      const status = ITEM_TERMINAL.has(nextStatus) ? nextStatus : "released";
      const result = resultSummary !== undefined ? { summary: resultSummary } : null;
      endAttempt(live.id, { status, endedAt: t, result });
    } else if (live && resultSummary !== undefined) {
      db.prepare("UPDATE attempts SET result_json=? WHERE id=?").run(JSON.stringify({ summary: resultSummary }), live.id);
    } else if (!live && (ITEM_TERMINAL.has(nextStatus) || resultSummary !== undefined)) {
      createClosingAttempt(ctx, id, prep);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function createClosingAttempt(ctx, id, prep) {
  const { cfg, systemSession, createAttempt, ITEM_TERMINAL } = ctx.core;
  const { existing, t, nextStatus, resultSummary } = prep;
  const session = prep.sessionId ? { id: prep.sessionId } : systemSession(id);
  createAttempt({
    itemId: id,
    sessionId: session.id,
    status: ITEM_TERMINAL.has(nextStatus) ? nextStatus : "running",
    claimedAt: existing.claimed_at ?? t,
    endedAt: ITEM_TERMINAL.has(nextStatus) ? (existing.closed_at ?? t) : null,
    leaseSeconds: cfg.leaseSeconds,
    result: resultSummary !== undefined ? { summary: resultSummary } : null,
  });
}

function taskAssigneeHarness(ctx, patch, prep) {
  const { existing, parsed } = prep;
  let assigneeHarness = patch.assignee_harness;
  if (patch.assigned !== undefined && patch.assignee_harness === undefined) {
    assigneeHarness = patch.assigned === null || patch.assigned === undefined
      ? null
      : (patch.harness ?? parsed?.harness ?? existing.assignee_harness);
  }
  return assigneeHarness;
}

function taskWriteItem(ctx, id, patch, prep, extra) {
  const { existing, t, enteringGate, leavingBlocked, gateType } = prep;
  const { sessionId, assigneeHarness } = extra;
  return ctx.apis.item.update(id, {
    status: patch.status,
    title: patch.title,
    description: patch.description,
    acceptance: patch.acceptance,
    priority: patch.priority,
    size: patch.size,
    ownerTeam: patch.ownerTeam,
    executionKind: patch.execution_kind ?? patch.executionKind,
    executionArgs: patch.execution_args ?? patch.executionArgs,
    assigneeHarness,
    assigneeAgent: patch.assigned,
    tags: patch.tags,
    actor: patch.actor ?? null,
    note: patch.note ?? null,
    sessionId,
    kind: patch.kind ?? (enteringGate ? (gateType ? "gate.opened" : "task.blocked") : (leavingBlocked && existing.gate_type ? "gate.dissolved" : undefined)),
    event: patch.event,
    updatedAt: t,
  });
}

function taskUpdate(ctx, id, patch) {
  const prep = taskUpdatePrep(ctx, id, patch);
  taskAttemptWrite(ctx, id, patch, prep);
  const assigneeHarness = taskAssigneeHarness(ctx, patch, prep);
  return taskWriteItem(ctx, id, patch, prep, { sessionId: prep.sessionId, assigneeHarness });
}

function blockOnDeps(ctx, { id, note = null, childId = null, actor = "system", at = null }) {
  const existing = taskGet(ctx, id);
  if (!existing) throw new Error(`task not found: ${id}`);
  if (!["backlog", "ready", "in_progress"].includes(existing.status)) {
    throw new Error(`${existing.id} is ${existing.status}; cannot wait on dependencies`);
  }
  const t = at ?? ctx.core.now();
  const state = { ...(existing.state_json ?? {}) };
  state.wait = {
    kind: "deps",
    since: t,
    ...(childId ? { childId } : {}),
    ...(note ? { reason: note } : {}),
  };
  blockOnDepsTxn(ctx, id, { existing, state, actor, note, childId }, t);
  return taskGet(ctx, id);
}

function blockOnDepsTxn(ctx, id, info, t) {
  const { existing, state, actor, note, childId } = info;
  const { db, liveAttempt, endAttempt, appendEvent } = ctx.core;
  db.exec("BEGIN IMMEDIATE");
  try {
    const live = liveAttempt(id);
    if (live) endAttempt(live.id, { status: "released", endedAt: t });
    db.prepare("UPDATE item_state SET revision=revision+1, status='blocked', state_json=?, updated_at=? WHERE item_id=?")
      .run(JSON.stringify(state), t, id);
    appendEvent({
      itemId: id, fromStatus: existing.status, toStatus: "blocked",
      kind: "deps.waiting", actor,
      note: note ?? (childId ? `waiting on ${childId}` : "waiting on dependencies"), at: t,
    });
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function resolveDepWait(ctx, row, dependencyView, t, resolved) {
  if (!depsResolved(dependencyView, row.item_id)) return;
  const status = row.assignee_harness && row.assignee_agent ? "ready" : "backlog";
  const state = JSON.parse(row.state_json || "{}");
  delete state.wait;
  ctx.core.db.prepare("UPDATE item_state SET revision=revision+1, status=?, state_json=?, updated_at=? WHERE item_id=?")
    .run(status, JSON.stringify(state), t, row.item_id);
  ctx.core.appendEvent({
    itemId: row.item_id, fromStatus: "blocked", toStatus: status,
    kind: "deps.resolved", actor: "system", note: "dependencies resolved", at: t,
  });
  resolved.push(row.item_id);
}

function resumeDependencyWaits(ctx, { at = null } = {}) {
  const { db, cfg, appendEvent } = ctx.core;
  const rows = db.prepare(`
    SELECT s.item_id, s.assignee_harness, s.assignee_agent, s.state_json
      FROM item_state s JOIN items i ON i.id = s.item_id
     WHERE i.kind = 'task' AND s.status = 'blocked' AND s.deleted_at IS NULL
       AND s.wait_kind = 'deps'
  `).all();
  const resolved = [];
  if (rows.length === 0) return resolved;
  const t = at ?? ctx.core.now();
  const dependencyView = { dep: ctx.apis.dep, item: ctx.apis.item, config: cfg };
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) resolveDepWait(ctx, row, dependencyView, t, resolved);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return resolved;
}

function taskDelete(ctx, id) {
  const r = ctx.core.db.prepare("DELETE FROM items WHERE id=? AND kind='task'").run(id);
  return r.changes > 0;
}

export function createTaskApi({ core, apis }) {
  const ctx = { core, apis };
  return {
    create: (opts = {}) => taskCreate(ctx, opts),
    get: (id) => taskGet(ctx, id),
    list: (opts = {}) => taskList(ctx, opts),
    update: (id, patch) => taskUpdate(ctx, id, patch),
    blockOnDeps: (opts = {}) => blockOnDeps(ctx, opts),
    resumeDependencyWaits: (opts = {}) => resumeDependencyWaits(ctx, opts),
    delete: (id) => taskDelete(ctx, id),
  };
}
