// Ask-gated tool approvals: the append-only approval ledger plus the linked
// human approval task, target park and one-time consume transition.

import { createHash } from "node:crypto";
import { newApprovalId, newItemId } from "./ids.js";
import { HUMAN_AGENT, HUMAN_HARNESS } from "../identity/reserved.js";
import {
  assertApprovalTargetParkable,
  parkForApprovalTx,
  restoreApprovalParkTx,
} from "./approval-park.js";

function sha256(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? "null" : encoded;
}

export function canonicalArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  const out = {};
  for (const key of Object.keys(args).sort()) {
    if (key === "_meta" || key.startsWith("winch_")) continue;
    if (args[key] === undefined) continue;
    out[key] = args[key];
  }
  return out;
}

export function argsHash(args) {
  return sha256(canonicalJson(canonicalArgs(args)));
}

function normalizeOrigin(origin = {}) {
  return {
    harness: String(origin?.harness ?? origin?.originHarness ?? "").trim(),
    agent: String(origin?.agent ?? origin?.originAgent ?? "").trim(),
    session: String(origin?.session ?? origin?.originSession ?? "").trim(),
  };
}

export function approvalFingerprint({ toolName, args, origin }) {
  const o = normalizeOrigin(origin);
  const hash = argsHash(args);
  return sha256(canonicalJson([String(toolName), hash, o.harness, o.agent, o.session]));
}

function rowView(row) {
  if (!row) return null;
  let args = {};
  try { args = JSON.parse(row.args_json); } catch { args = {}; }
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    toolName: row.tool_name,
    args,
    argsJson: row.args_json,
    argsHash: row.args_hash,
    originHarness: row.origin_harness,
    originAgent: row.origin_agent,
    originSession: row.origin_session,
    origin: {
      harness: row.origin_harness,
      agent: row.origin_agent,
      session: row.origin_session,
    },
    targetItemId: row.target_item_id ?? null,
    hitlItemId: row.hitl_item_id,
    serverId: row.server_id,
    status: row.status,
    requestedAt: row.requested_at,
    decidedAt: row.decided_at ?? null,
    decider: row.decider ?? null,
    decisionNote: row.decision_note ?? null,
    consumedAt: row.consumed_at ?? null,
  };
}

function approvalError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function normalizeDecision(decision) {
  if (decision === "approved" || decision === "approve") return "approved";
  if (decision === "denied" || decision === "deny") return "denied";
  throw approvalError("approval_invalid_decision", `invalid approval decision: ${decision}`);
}

export function createApprovalApi({ core }) {
  const { db, now, appendEvent, jsonOut } = core;

  function raw(id) {
    return db.prepare("SELECT * FROM tool_approvals WHERE id=?").get(String(id)) ?? null;
  }

  function rawByHitl(itemId) {
    return db.prepare("SELECT * FROM tool_approvals WHERE hitl_item_id=?").get(String(itemId)) ?? null;
  }

  function rawPending(fp) {
    return db.prepare("SELECT * FROM tool_approvals WHERE fingerprint=? AND status='pending'").get(fp) ?? null;
  }

  function rawApprovedUnconsumed(fp) {
    return db.prepare(
      "SELECT * FROM tool_approvals WHERE fingerprint=? AND status='approved' AND consumed_at IS NULL ORDER BY requested_at ASC LIMIT 1",
    ).get(fp) ?? null;
  }

  function updateTaskStatus(taskId, { fromStatus, toStatus, kind, actor = null, note = null, at }) {
    db.prepare(`
      UPDATE item_state SET revision=revision+1, status=?,
                            closed_at=CASE WHEN ? IN ('done','cancelled') THEN COALESCE(closed_at, ?) ELSE NULL END,
                            updated_at=?
       WHERE item_id=?
    `).run(toStatus, toStatus, at, at, taskId);
    appendEvent({
      itemId: taskId,
      fromStatus,
      toStatus,
      kind,
      actor,
      note,
      at,
    });
  }

  const api = {
    createPending({ toolName, args, origin, targetItemId = null, serverId = null, at = null } = {}) {
      const tool = typeof toolName === "string" ? toolName.trim() : "";
      if (!tool) throw approvalError("approval_invalid", "approval requires a tool name");
      const o = normalizeOrigin(origin);
      if (!o.harness || !o.agent || !o.session) {
        throw approvalError("approval_invalid", "approval requires a full origin triple");
      }
      const cleanArgs = canonicalArgs(args);
      const argsJson = canonicalJson(cleanArgs);
      const hash = sha256(argsJson);
      const fingerprint = sha256(canonicalJson([tool, hash, o.harness, o.agent, o.session]));
      const t = at ?? now();
      const approvalId = newApprovalId();
      const hitlItemId = newItemId();
      const server = serverId == null || serverId === "" ? "local" : String(serverId);

      db.exec("BEGIN IMMEDIATE");
      try {
        const duplicate = rawPending(fingerprint);
        if (duplicate) {
          throw approvalError(
            "approval_pending",
            `approval ${duplicate.id} is already pending`,
            { approvalId: duplicate.id, approval: rowView(duplicate) },
          );
        }
        if (targetItemId) assertApprovalTargetParkable(core, targetItemId);
        const title = `Approval: ${tool}`;
        const description = [
          `Tool approval request for ${tool}.`,
          `Origin: ${o.harness}:${o.agent}:${o.session}`,
          `Target: ${targetItemId ?? "(none)"}`,
          `Args: ${argsJson}`,
          `Decide with: winch hitl resolve ${hitlItemId} --approve|--deny [--note <text>]`,
        ].join("\n");
        db.prepare(`
          INSERT INTO items(id, kind, parent_id, child_key, visit_seq, title, description, acceptance,
                            priority, size, owner_team, created_by, execution_kind, execution_args, created_at)
          VALUES (?, 'task', ?, NULL, 0, ?, ?, NULL, 50, NULL, NULL, NULL, 'approval', '{}', ?)
        `).run(hitlItemId, targetItemId ?? null, title, description, t);
        db.prepare(`
          INSERT INTO item_state(item_id, revision, status, state_json, assignee_harness, assignee_agent,
                                 updated_at, closed_at, deleted_at)
          VALUES (?, 0, 'ready', '{}', ?, ?, ?, NULL, NULL)
        `).run(hitlItemId, HUMAN_HARNESS, HUMAN_AGENT, t);
        db.prepare(`
          INSERT INTO tool_approvals(
            id, fingerprint, tool_name, args_json, args_hash,
            origin_harness, origin_agent, origin_session,
            target_item_id, hitl_item_id, server_id, status, requested_at,
            decided_at, decider, decision_note, consumed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL)
        `).run(
          approvalId, fingerprint, tool, argsJson, hash,
          o.harness, o.agent, o.session,
          targetItemId ?? null, hitlItemId, server, t,
        );
        appendEvent({
          itemId: hitlItemId,
          fromStatus: null,
          toStatus: "ready",
          kind: "task.created",
          actor: o.agent,
          note: `approval requested: ${tool}`,
          at: t,
        });
        if (targetItemId) {
          parkForApprovalTx({
            core,
            itemId: targetItemId,
            approvalTaskId: hitlItemId,
            approvalId,
            actor: o.agent,
            note: `waiting on approval ${approvalId} (${tool})`,
            at: t,
          });
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        if (err?.code === "SQLITE_CONSTRAINT_UNIQUE" || /UNIQUE constraint failed/.test(String(err?.message))) {
          const duplicate = rawPending(fingerprint);
          if (duplicate) {
            throw approvalError(
              "approval_pending",
              `approval ${duplicate.id} is already pending`,
              { approvalId: duplicate.id, approval: rowView(duplicate) },
            );
          }
        }
        throw err;
      }
      return rowView(raw(approvalId));
    },

    get(id) {
      return rowView(raw(id));
    },

    getByHitlItemId(itemId) {
      return rowView(rawByHitl(itemId));
    },

    findPending(fingerprint) {
      return rowView(rawPending(String(fingerprint)));
    },

    findApprovedUnconsumed(fingerprint) {
      return rowView(rawApprovedUnconsumed(String(fingerprint)));
    },

    list({ status = null, toolName = null } = {}) {
      const where = [];
      const args = [];
      if (status) { where.push("status=?"); args.push(status); }
      if (toolName) { where.push("tool_name=?"); args.push(toolName); }
      const sql = `SELECT * FROM tool_approvals${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY requested_at ASC, id ASC`;
      return db.prepare(sql).all(...args).map(rowView);
    },

    decide({ approvalId, decision, decider = "operator", note = null, at = null } = {}) {
      const decided = normalizeDecision(decision);
      const t = at ?? now();
      const who = String(decider ?? "operator");
      const decisionNote = note == null ? null : String(note);
      let out;
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = raw(approvalId);
        if (!row) throw approvalError("approval_not_found", `approval not found: ${approvalId}`);
        if (row.status !== "pending") {
          throw approvalError(
            "approval_already_decided",
            `approval ${approvalId} is already ${row.status}`,
            { approval: rowView(row) },
          );
        }
        const r = db.prepare(`
          UPDATE tool_approvals SET status=?, decided_at=?, decider=?, decision_note=?
           WHERE id=? AND status='pending'
        `).run(decided, t, who, decisionNote, approvalId);
        if (r.changes === 0) {
          throw approvalError("approval_already_decided", `approval ${approvalId} is no longer pending`);
        }
        const task = core.getRow(row.hitl_item_id, { includeDeleted: true });
        let taskRecord = null;
        if (task) {
          const nextTaskStatus = decided === "approved" ? "in_progress" : "cancelled";
          if (task.status !== nextTaskStatus) {
            updateTaskStatus(row.hitl_item_id, {
              fromStatus: task.status,
              toStatus: nextTaskStatus,
              kind: decided === "approved" ? "approval.approved" : "approval.denied",
              actor: who,
              note: decisionNote ?? `approval ${decided}`,
              at: t,
            });
          }
          taskRecord = core.getRow(row.hitl_item_id, { includeDeleted: true });
        }
        let targetRestored = false;
        if (decided === "denied" && row.target_item_id) {
          const targetBefore = core.getRow(row.target_item_id, { includeDeleted: true });
          restoreApprovalParkTx({
            core,
            itemId: row.target_item_id,
            approvalId,
            actor: who,
            note: decisionNote ?? `approval ${approvalId} denied`,
            at: t,
          });
          const targetAfter = core.getRow(row.target_item_id, { includeDeleted: true });
          targetRestored = targetBefore?.state_json?.wait?.kind === "approval" &&
            targetAfter?.state_json?.wait?.kind !== "approval";
        }
        db.exec("COMMIT");
        out = {
          ok: true,
          approval: rowView(raw(approvalId)),
          task: taskRecord,
          targetRestored,
        };
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
      return out;
    },

    consume({ approvalId, fingerprint = null, at = null } = {}) {
      const t = at ?? now();
      let out;
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = raw(approvalId);
        if (!row) {
          db.exec("ROLLBACK");
          return { ok: false, reason: "not_found", approval: null };
        }
        if (fingerprint != null && row.fingerprint !== String(fingerprint)) {
          db.exec("ROLLBACK");
          return { ok: false, reason: "fingerprint_mismatch", approval: rowView(row) };
        }
        if (row.status === "pending") {
          db.exec("ROLLBACK");
          return { ok: false, reason: "not_approved", approval: rowView(row) };
        }
        if (row.status === "denied") {
          db.exec("ROLLBACK");
          return { ok: false, reason: "denied", approval: rowView(row) };
        }
        if (row.consumed_at != null) {
          db.exec("ROLLBACK");
          return { ok: false, reason: "already_consumed", approval: rowView(row) };
        }
        const r = db.prepare(`
          UPDATE tool_approvals SET consumed_at=?
           WHERE id=? AND fingerprint=? AND status='approved' AND consumed_at IS NULL
        `).run(t, approvalId, row.fingerprint);
        if (r.changes === 0) {
          db.exec("ROLLBACK");
          const current = raw(approvalId);
          return { ok: false, reason: "already_consumed", approval: rowView(current) };
        }
        if (row.target_item_id) {
          restoreApprovalParkTx({
            core,
            itemId: row.target_item_id,
            approvalId,
            actor: "system",
            note: `approval ${approvalId} consumed`,
            at: t,
          });
        }
        const task = core.getRow(row.hitl_item_id, { includeDeleted: true });
        if (task && task.status !== "done" && task.status !== "cancelled") {
          updateTaskStatus(row.hitl_item_id, {
            fromStatus: task.status,
            toStatus: "done",
            kind: "approval.consumed",
            actor: "system",
            note: `approval ${approvalId} consumed`,
            at: t,
          });
        }
        db.exec("COMMIT");
        out = {
          ok: true,
          approval: rowView(raw(approvalId)),
          task: core.getRow(row.hitl_item_id, { includeDeleted: true }),
        };
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
      return out;
    },
  };

  return api;
}
