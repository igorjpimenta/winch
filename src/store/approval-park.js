// Exact-state parking for ask-gated approvals. A parked target keeps a
// snapshot of its prior status, wait state, assignment and live attempt row so
// the last resolving approval restores the target byte-for-byte.

function parkError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function cloneState(value) {
  if (value === null || typeof value !== "object") return {};
  try { return JSON.parse(JSON.stringify(value)); } catch { return {}; }
}

export function assertApprovalTargetParkable(core, itemId) {
  const row = core.getRow(itemId, { includeDeleted: true });
  if (!row) {
    throw parkError("approval_target_not_found", `approval target not found: ${itemId}`, { itemId });
  }
  if (row.deleted_at != null || row.status === "done" || row.status === "cancelled") {
    throw parkError(
      "approval_target_unparkable",
      `approval target ${itemId} is ${row.deleted_at != null ? "deleted" : row.status}`,
      { itemId, status: row.status },
    );
  }
  const wait = row.state_json?.wait ?? null;
  if (row.status === "blocked" && wait?.kind !== "approval") {
    throw parkError(
      "approval_target_unparkable",
      `approval target ${itemId} is blocked on ${wait?.kind ?? "manual block"}`,
      { itemId, status: row.status },
    );
  }
  return row;
}

export function parkForApprovalTx({
  core, itemId, approvalTaskId = null, approvalId = null, actor = "system", note = null, at = null,
}) {
  const { db, now, appendEvent } = core;
  const t = at ?? now();
  const row = assertApprovalTargetParkable(core, itemId);
  if (approvalTaskId) {
    db.prepare(`
      INSERT OR IGNORE INTO item_edges(from_item_id, to_item_id, kind, created_at)
      VALUES (?, ?, 'depends_on', ?)
    `).run(itemId, approvalTaskId, t);
  }
  const wait = row.state_json?.wait ?? null;
  if (row.status === "blocked" && wait?.kind === "approval") {
    const blockers = Array.isArray(wait.blockers)
      ? [...wait.blockers]
      : (wait.approvalId ? [wait.approvalId] : []);
    if (approvalId && !blockers.includes(approvalId)) blockers.push(approvalId);
    const nextWait = {
      ...wait,
      blockers,
      ...(wait.approvalId ? {} : (approvalId ? { approvalId } : {})),
    };
    const nextState = { ...cloneState(row.state_json), wait: nextWait };
    db.prepare(
      "UPDATE item_state SET revision=revision+1, state_json=?, updated_at=? WHERE item_id=?",
    ).run(JSON.stringify(nextState), t, itemId);
    appendEvent({
      itemId,
      fromStatus: "blocked",
      toStatus: "blocked",
      kind: "approval.waiting",
      actor,
      note: note ?? `waiting on approval${approvalId ? ` ${approvalId}` : ""}`,
      at: t,
    });
    return core.getRow(itemId, { includeDeleted: true });
  }

  const live = core.liveAttempt(itemId);
  const priorState = cloneState(row.state_json);
  const snapshot = {
    status: row.status,
    stateJson: priorState,
    priorWait: priorState.wait ?? null,
    assigneeHarness: row.assignee_harness ?? null,
    assigneeAgent: row.assignee_agent ?? null,
    closedAt: row.closed_at ?? null,
    liveAttempt: live ? { ...live } : null,
  };
  if (live) core.endAttempt(live.id, { status: "released", endedAt: t });
  const nextWait = {
    kind: "approval",
    since: t,
    ...(approvalId ? { approvalId } : {}),
    blockers: approvalId ? [approvalId] : [],
    base: snapshot,
  };
  const nextState = { ...priorState, wait: nextWait };
  db.prepare(`
    UPDATE item_state SET revision=revision+1, status='blocked', state_json=?, updated_at=?
     WHERE item_id=?
  `).run(JSON.stringify(nextState), t, itemId);
  appendEvent({
    itemId,
    fromStatus: row.status,
    toStatus: "blocked",
    kind: "approval.waiting",
    actor,
    note: note ?? `waiting on approval${approvalId ? ` ${approvalId}` : ""}`,
    at: t,
  });
  return core.getRow(itemId, { includeDeleted: true });
}

export function restoreApprovalParkTx({
  core, itemId, approvalId = null, actor = "system", note = null, at = null,
}) {
  const { db, now, appendEvent } = core;
  const t = at ?? now();
  const row = core.getRow(itemId, { includeDeleted: true });
  if (!row) return null;
  const state = cloneState(row.state_json);
  const wait = state.wait;
  if (!wait || wait.kind !== "approval") return row;
  const blockers = Array.isArray(wait.blockers)
    ? [...wait.blockers]
    : (wait.approvalId ? [wait.approvalId] : []);
  const remaining = approvalId == null
    ? blockers.slice(1)
    : blockers.filter((id) => id !== approvalId);
  if (approvalId != null && remaining.length === blockers.length) return row;

  if (remaining.length > 0) {
    const nextWait = { ...wait, blockers: remaining, approvalId: remaining[0] };
    const nextState = { ...state, wait: nextWait };
    db.prepare(
      "UPDATE item_state SET revision=revision+1, state_json=?, updated_at=? WHERE item_id=?",
    ).run(JSON.stringify(nextState), t, itemId);
    appendEvent({
      itemId,
      fromStatus: row.status,
      toStatus: row.status,
      kind: "approval.resolved",
      actor,
      note: note ?? `approval ${approvalId} resolved; ${remaining.length} blocker(s) remain`,
      at: t,
    });
    return core.getRow(itemId, { includeDeleted: true });
  }

  const base = wait.base ?? {};
  const priorState = base.stateJson && typeof base.stateJson === "object"
    ? cloneState(base.stateJson)
    : {};
  const status = base.status ?? row.status;
  const harness = base.assigneeHarness ?? null;
  const agent = base.assigneeAgent ?? null;
  const closedAt = base.closedAt ?? null;
  db.prepare(`
    UPDATE item_state SET revision=revision+1, status=?, state_json=?, assignee_harness=?,
                          assignee_agent=?, updated_at=?, closed_at=?, deleted_at=NULL
     WHERE item_id=?
  `).run(status, JSON.stringify(priorState), harness, agent, t, closedAt, itemId);
  const live = base.liveAttempt;
  if (live?.id) {
    db.prepare(`
      UPDATE attempts SET session_id=?, consumer_id=?, owner_instance=?, lease_epoch=?, status=?,
                          claimed_at=?, heartbeat_at=?, lease_seconds=?, ended_at=NULL,
                          result_json=?, error_type=?, gate_record_json=?
       WHERE id=? AND item_id=?
    `).run(
      live.session_id, live.consumer_id ?? null, live.owner_instance ?? null, live.lease_epoch ?? 0,
      live.status ?? "running", live.claimed_at, live.heartbeat_at ?? null, live.lease_seconds,
      live.result_json ?? null, live.error_type ?? null, live.gate_record_json ?? null,
      live.id, itemId,
    );
  }
  appendEvent({
    itemId,
    fromStatus: row.status,
    toStatus: status,
    kind: "approval.resolved",
    actor,
    note: note ?? `approval ${approvalId} resolved; restored ${status}`,
    at: t,
  });
  return core.getRow(itemId, { includeDeleted: true });
}
