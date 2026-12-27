// Create/update/drop/restore for the recursive item tree. Split out of
// items.js so both files stay within the repo's size gates; items.js owns the
// read side and wires these in as the itemApi methods.

import { newItemId } from "./ids.js";
import { resolveAssignmentPair } from "../identity/reserved.js";
import { EXECUTION_KINDS, ITEM_KINDS } from "./schema.js";
import { describeUnmet, validateDeclarations } from "../capabilities/index.js";

function createValidate(ctx, input = {}) {
  const { db, now, STATUSES_BY_KIND, DEFAULT_STATUS } = ctx.core;
  const kind = input.kind;
  if (!ITEM_KINDS.includes(kind)) throw new Error(`invalid item kind: ${kind}`);
  const id = input.id || newItemId();
  const pair = resolveAssignmentPair(
    input.assigneeAgent ?? (input.assigned ?? null),
    input.assigneeHarness ?? null,
  );
  const assigneeHarness = pair.harness;
  const assigneeAgent = pair.agent;
  if ((assigneeHarness === null || assigneeHarness === undefined) !== (assigneeAgent === null || assigneeAgent === undefined)) {
    throw new Error(`assignment is a pair: ${id}`);
  }
  const assigned = assigneeHarness !== null && assigneeHarness !== undefined
    && assigneeAgent !== null && assigneeAgent !== undefined;
  const status = input.status ?? DEFAULT_STATUS[kind];
  if (!STATUSES_BY_KIND[kind].includes(status)) throw new Error(`invalid ${kind} status: ${status}`);
  if (status === "ready" && !assigned) throw new Error(`ready item requires an assignment: ${id}`);
  const executionKind = input.executionKind ?? "manual";
  if (!EXECUTION_KINDS.includes(executionKind)) throw new Error(`invalid execution_kind: ${executionKind}`);
  const childKey = (input.childKey === null || input.childKey === undefined) || input.childKey === "" ? null : String(input.childKey);
  const visitSeq = (input.visitSeq === null || input.visitSeq === undefined) ? 0 : Number(input.visitSeq);
  if (!Number.isInteger(visitSeq) || visitSeq < 0) throw new Error(`invalid visit_seq: ${id}`);
  const parentId = kind === "epic" ? null : (input.parentId ?? null);
  if (kind !== "epic" && !parentId) throw new Error(`${kind} requires a parentId`);
  validateParent(db, kind, parentId);
  return { id, kind, assigneeHarness, assigneeAgent, assigned, status, executionKind, childKey, visitSeq, parentId, t: input.createdAt ?? now() };
}

function validateParent(db, kind, parentId) {
  if (!parentId) return;
  const parent = db.prepare("SELECT kind FROM items WHERE id=?").get(parentId);
  if (!parent) throw new Error(`parent not found: ${parentId}`);
  if (kind === "story" && parent.kind !== "epic") throw new Error(`story parent must be an epic: ${parentId}`);
  if (kind === "task" && parent.kind !== "story" && parent.kind !== "task") throw new Error(`task parent must be a story or task: ${parentId}`);
}

function insertNewItem(ctx, id, data, input) {
  const { db, ITEM_TERMINAL } = ctx.core;
  db.prepare(`
    INSERT INTO items(id, kind, parent_id, child_key, visit_seq, title, description, acceptance,
                      priority, size, owner_team, created_by, execution_kind, execution_args, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, data.kind, data.parentId, data.childKey, data.visitSeq, input.title,
    input.description ?? null, input.acceptance ?? null,
    input.priority ?? 50, input.size ?? null, input.ownerTeam ?? null,
    input.createdBy ?? null, data.executionKind, JSON.stringify(input.executionArgs ?? {}), data.t,
  );
  db.prepare(`
    INSERT INTO item_state(item_id, revision, status, state_json, assignee_harness, assignee_agent, updated_at, closed_at, deleted_at)
    VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, data.status, JSON.stringify(input.state ?? {}),
    data.assigneeHarness, data.assigneeAgent,
    data.t, ITEM_TERMINAL.has(data.status) ? data.t : null, null,
  );
}

function insertNewItemTags(ctx, id, input, declared, t) {
  const { db } = ctx.core;
  for (const tag of input.tags ?? []) {
    db.prepare("INSERT OR IGNORE INTO item_tags(item_id, tag, source, created_at) VALUES (?, ?, ?, ?)")
      .run(id, String(tag), input.tagSource ?? "assign", t);
  }
  for (const name of declared) {
    db.prepare("INSERT OR IGNORE INTO item_capabilities(item_id, name, source, created_at) VALUES (?, ?, ?, ?)")
      .run(id, String(name), input.capabilitySource ?? "plan", t);
  }
}

function createItemEvent(ctx, id, data, input) {
  ctx.core.appendEvent({
    itemId: id,
    fromStatus: null,
    toStatus: data.status,
    kind: `${data.kind}.created`,
    actor: input.actor ?? null,
    note: input.note ?? `${data.kind} created`,
    at: data.t,
  });
}

function maybeAssignAtBirth(ctx, id, data, input) {
  const { status, kind, assigned, assigneeAgent, t } = data;
  // Birth is always the default (backlog); an assignee on the create
  // call is an assignment, so it moves the item to ready immediately.
  // Readiness promises every declared layer exists, whichever branch
  // produces it: an explicit `ready` or an assignment at birth.
  if (status === "ready" || (assigned && status === "backlog")) {
    const missing = ctx.apis.capability?.unmet?.(id) ?? [];
    if (missing.length) throw new Error(`${id} cannot be ready: ${describeUnmet(missing)}`);
  }
  if (assigned && status === "backlog") {
    ctx.core.db.prepare("UPDATE item_state SET revision=revision+1, status='ready', updated_at=? WHERE item_id=?").run(t, id);
    if (input.emit !== false) {
      ctx.core.appendEvent({
        itemId: id,
        fromStatus: "backlog",
        toStatus: "ready",
        kind: `${kind}.assigned`,
        actor: input.actor ?? null,
        note: `assign ${assigneeAgent}`,
        at: t,
      });
    }
  }
}

function itemCreate(ctx, input = {}) {
  const data = createValidate(ctx, input);
  const { id, kind, t } = data;
  const wantWorkspace = kind === "task" && ctx.apis.capability.enabled("workspace");
  const hadWorkspace = wantWorkspace ? Boolean(ctx.apis.workspace.get(id)) : false;
  // A story declares for the tasks it will fan out into, so what must
  // accept the name is the child kind.
  const declared = validateDeclarations(kind === "story" ? "task" : kind, input.capabilities);
  let workspaceDir = null;
  ctx.core.db.exec("BEGIN IMMEDIATE");
  try {
    insertNewItem(ctx, id, data, input);
    if (wantWorkspace) workspaceDir = ctx.apis.workspace.create({ itemId: id, at: t }).path;
    insertNewItemTags(ctx, id, input, declared, t);
    if (input.emit !== false) createItemEvent(ctx, id, data, input);
    maybeAssignAtBirth(ctx, id, data, input);
    ctx.core.db.exec("COMMIT");
  } catch (err) {
    ctx.core.db.exec("ROLLBACK");
    if (workspaceDir && !hadWorkspace) ctx.apis.workspace.removeDir(workspaceDir);
    throw err;
  }
  return ctx.api.get(id, { includeDeleted: true });
}

function updateValidate(ctx, id, patch, existing) {
  const { STATUSES_BY_KIND, now } = ctx.core;
  let status = patch.status ?? existing.status;
  if (!STATUSES_BY_KIND[existing.kind].includes(status)) throw new Error(`invalid ${existing.kind} status: ${status}`);
  const executionKind = patch.executionKind ?? existing.execution_kind;
  if (!EXECUTION_KINDS.includes(executionKind)) throw new Error(`invalid execution_kind: ${executionKind}`);
  const declared = patch.capabilities === undefined
    ? null
    : validateDeclarations(existing.kind === "story" ? "task" : existing.kind, patch.capabilities);
  const t = patch.updatedAt ?? now();
  return { status, executionKind, declared, t };
}

function updateFields(patch, existing, executionKind) {
  return {
    title: patch.title ?? existing.title,
    description: patch.description !== undefined ? patch.description : existing.description,
    acceptance: patch.acceptance !== undefined ? patch.acceptance : existing.acceptance,
    priority: patch.priority ?? existing.priority,
    size: patch.size !== undefined ? patch.size : existing.size,
    owner_team: patch.ownerTeam !== undefined ? patch.ownerTeam : existing.owner_team,
    created_by: patch.createdBy !== undefined ? patch.createdBy : existing.created_by,
    execution_kind: executionKind,
    execution_args: patch.executionArgs !== undefined ? patch.executionArgs : existing.execution_args,
    assignee_harness: patch.assigneeHarness !== undefined ? patch.assigneeHarness : existing.assignee_harness,
    assignee_agent: patch.assigneeAgent !== undefined ? patch.assigneeAgent : existing.assignee_agent,
    state_json: patch.state !== undefined ? patch.state : existing.state_json,
    closed_at: patch.closedAt !== undefined ? patch.closedAt : existing.closed_at,
    deleted_at: patch.deletedAt !== undefined ? patch.deletedAt : existing.deleted_at,
  };
}

function updateNext(ctx, id, patch, existing, check) {
  const next = updateFields(patch, existing, check.executionKind);
  if (patch.assigned !== undefined) next.assignee_agent = patch.assigned ?? null;
  const pair = resolveAssignmentPair(next.assignee_agent, next.assignee_harness);
  next.assignee_agent = pair.agent;
  next.assignee_harness = pair.harness;
  if (next.assignee_agent === null || next.assignee_agent === undefined) next.assignee_harness = null;
  else if (next.assignee_harness === null || next.assignee_harness === undefined) throw new Error(`assignment requires a harness: ${id}`);
  if (patch.status && ctx.core.ITEM_TERMINAL.has(check.status) && !existing.closed_at) next.closed_at = check.t;
  if (patch.status && !ctx.core.ITEM_TERMINAL.has(check.status) && existing.closed_at && patch.closedAt === undefined) next.closed_at = null;
  if ((next.assignee_harness === null || next.assignee_harness === undefined) !== (next.assignee_agent === null || next.assignee_agent === undefined)) {
    throw new Error(`assignment is a pair: ${id}`);
  }
  return next;
}

function updateStatusRules(id, status, next, existing, patch) {
  const assignmentChanged = patch.assigneeHarness !== undefined || patch.assigneeAgent !== undefined || patch.assigned !== undefined;
  if (patch.status === undefined && assignmentChanged) {
    if (status === "ready" && (next.assignee_harness === null || next.assignee_harness === undefined || next.assignee_agent === null || next.assignee_agent === undefined)) status = "backlog";
    else if (status === "backlog" && next.assignee_harness !== null && next.assignee_harness !== undefined && next.assignee_agent !== null && next.assignee_agent !== undefined) status = "ready";
  }
  if (status === "ready" && (next.assignee_harness === null || next.assignee_harness === undefined || next.assignee_agent === null || next.assignee_agent === undefined)) {
    throw new Error(`ready item requires an assignment: ${id}`);
  }
  return status;
}

function updateTransitionKind(ctx, status, next, existing, patch) {
  if (existing.status === "blocked" && status !== "blocked" && next.state_json?.wait?.kind === "deps") {
    const state = { ...next.state_json };
    delete state.wait;
    next.state_json = state;
  }
  const statusChanged = status !== existing.status;
  const note = patch.note ?? null;
  const actor = patch.actor ?? (statusChanged ? "system" : null);
  const kind = patch.kind ?? ctx.core.kindForTransition(existing.kind, existing.status, status, existing.gate_type);
  return { statusChanged, note, actor, kind };
}

function updateApplyItems(ctx, id, next, status, t) {
  const { db } = ctx.core;
  db.prepare(`
    UPDATE items SET title=?, description=?, acceptance=?, priority=?, size=?, owner_team=?,
                     created_by=?, execution_kind=?, execution_args=?
     WHERE id=?
  `).run(next.title, next.description, next.acceptance, next.priority, next.size, next.owner_team,
    next.created_by, next.execution_kind, JSON.stringify(next.execution_args ?? {}), id);
  db.prepare(`
    UPDATE item_state SET revision=revision+1, status=?, state_json=?, assignee_harness=?, assignee_agent=?,
                          updated_at=?, closed_at=?, deleted_at=?
     WHERE item_id=?
  `).run(status, JSON.stringify(next.state_json ?? {}), next.assignee_harness, next.assignee_agent,
    t, next.closed_at, next.deleted_at, id);
}

function updateTags(ctx, id, patch, t) {
  if (patch.tags === undefined) return;
  ctx.core.db.prepare("DELETE FROM item_tags WHERE item_id=?").run(id);
  for (const tag of patch.tags ?? []) {
    ctx.core.db.prepare("INSERT OR IGNORE INTO item_tags(item_id, tag, source, created_at) VALUES (?, ?, ?, ?)")
      .run(id, String(tag), patch.tagSource ?? "assign", t);
  }
}

function updateCapabilities(ctx, id, patch, info) {
  const { declared, status, t } = info;
  if (patch.capabilities === undefined) return;
  ctx.core.db.prepare("DELETE FROM item_capabilities WHERE item_id=?").run(id);
  for (const name of declared ?? []) {
    ctx.core.db.prepare("INSERT OR IGNORE INTO item_capabilities(item_id, name, source, created_at) VALUES (?, ?, ?, ?)")
      .run(id, String(name), patch.capabilitySource ?? "plan", t);
  }
  // Changing what a ready item needs re-opens the same question the
  // assign gate asks; a new declaration cannot be a silent downgrade.
  if (status === "ready") {
    const missing = ctx.apis.capability?.unmet?.(id) ?? [];
    if (missing.length) throw new Error(`${id} cannot be ready: ${describeUnmet(missing)}`);
  }
}

function updateEvent(ctx, id, patch, info) {
  const { existing, status, transition, t } = info;
  if (!(transition.statusChanged || patch.event)) return;
  ctx.core.appendEvent({
    itemId: id,
    attemptId: patch.attemptId ?? null,
    sessionId: patch.sessionId ?? null,
    fromStatus: existing.status,
    toStatus: status,
    kind: transition.kind,
    actor: transition.actor,
    note: transition.note,
    payload: patch.payload ?? null,
    at: t,
  });
}

function itemUpdate(ctx, id, patch = {}) {
  const existing = ctx.core.getRow(id, { includeDeleted: true });
  if (!existing) throw new Error(`item not found: ${id}`);
  const check = updateValidate(ctx, id, patch, existing);
  const next = updateNext(ctx, id, patch, existing, check);
  const status = updateStatusRules(id, check.status, next, existing, patch);
  const transition = updateTransitionKind(ctx, status, next, existing, patch);
  ctx.core.db.exec("BEGIN IMMEDIATE");
  try {
    updateApplyItems(ctx, id, next, status, check.t);
    updateTags(ctx, id, patch, check.t);
    updateCapabilities(ctx, id, patch, { declared: check.declared, status, t: check.t });
    updateEvent(ctx, id, patch, { existing, status, transition, t: check.t });
    ctx.core.db.exec("COMMIT");
  } catch (err) {
    ctx.core.db.exec("ROLLBACK");
    throw err;
  }
  return ctx.api.get(id, { includeDeleted: true });
}

export { itemCreate, itemUpdate };
