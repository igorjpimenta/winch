// Ask-gated tool approvals: the append-only approval ledger plus the linked
// human approval task, target park and one-time consume transition.

import { createHash } from "node:crypto";
import { newApprovalId, newItemId } from "./ids.js";
import { HUMAN_AGENT, HUMAN_HARNESS } from "../identity/reserved.js";
import { resolveApprovalOwner, ownerRouteAvailable } from "../approvals/owner.js";
import { classifyApprovalRisk } from "../approvals/risk.js";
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
    stage: row.stage,
    ownerAgent: row.owner_agent ?? null,
    ownerHarness: row.owner_harness ?? null,
    ownerDecision: row.owner_decision ?? null,
    ownerConfidence: row.owner_confidence ?? null,
    ownerNote: row.owner_note ?? null,
    ownerAnsweredAt: row.owner_answered_at ?? null,
    confidenceThreshold: row.confidence_threshold,
    humanDecision: row.human_decision ?? null,
    humanDecider: row.human_decider ?? null,
    humanNote: row.human_note ?? null,
    humanDecidedAt: row.human_decided_at ?? null,
    escalationReason: row.escalation_reason ?? null,
    escalatedAt: row.escalated_at ?? null,
    expiresAt: row.expires_at ?? null,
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
  if (decision === "escalate" || decision === "escalated") return "escalate";
  throw approvalError("approval_invalid_decision", `invalid approval decision: ${decision}`);
}

function normalizeConfidence(confidence) {
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw approvalError("approval_invalid_confidence", "confidence must be a number between 0 and 1");
  }
  return confidence;
}

export function createApprovalApi({ core, apis, getStore }) {
  const { db, cfg, now, appendEvent } = core;
  const store = () => getStore();
  const pollTtlMs = () => cfg?.approvalPollTtlMs ?? 600000;
  const confidenceThreshold = () => cfg?.approvalConfidenceThreshold ?? 0.8;
  const riskGateEnabled = () => cfg?.approvalRiskGate !== false;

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
    appendEvent({ itemId: taskId, fromStatus, toStatus, kind, actor, note, at });
  }

  function updateCarrierAssignment(taskId, { fromStatus, status, harness, agent, kind, actor, note, at }) {
    db.prepare(`
      UPDATE item_state SET revision=revision+1, status=?, assignee_harness=?, assignee_agent=?,
                            closed_at=CASE WHEN ? IN ('done','cancelled') THEN COALESCE(closed_at, ?) ELSE NULL END,
                            updated_at=?
       WHERE item_id=?
    `).run(status, harness, agent, status, at, at, taskId);
    appendEvent({ itemId: taskId, fromStatus, toStatus: status, kind, actor, note, at });
  }

  function appendHumanInstruction(row, at) {
    const line = `Decide with: winch hitl resolve ${row.hitl_item_id} --approve|--deny [--note <text>]`;
    const current = db.prepare("SELECT description FROM items WHERE id=?").get(row.hitl_item_id)?.description ?? "";
    if (current.includes(line)) return;
    db.prepare("UPDATE items SET description=? WHERE id=?")
      .run(`${current}\n${line}`.trim(), row.hitl_item_id);
  }

  function escalateToHumanTx({ row, reason, actor, note, at }) {
    db.prepare(`
      UPDATE tool_approvals SET stage='human', escalation_reason=?, escalated_at=COALESCE(escalated_at, ?), expires_at=NULL
       WHERE id=? AND status='pending'
    `).run(reason, at, row.id);
    const task = core.getRow(row.hitl_item_id, { includeDeleted: true });
    if (task && task.status !== "cancelled" && task.status !== "done") {
      updateCarrierAssignment(row.hitl_item_id, {
        fromStatus: task.status, status: "ready", harness: HUMAN_HARNESS, agent: HUMAN_AGENT,
        kind: "approval.escalated", actor, note: note ?? `approval ${row.id} escalated: ${reason}`, at,
      });
      appendHumanInstruction(row, at);
    }
  }

  function finalizeTx({ row, decision, decider, note, at }) {
    const targetBefore = row.target_item_id
      ? core.getRow(row.target_item_id, { includeDeleted: true })
      : null;
    db.prepare(`
      UPDATE tool_approvals SET status=?, stage='resolved', decided_at=?, decider=?, decision_note=?, expires_at=NULL
       WHERE id=? AND status='pending'
    `).run(decision, at, decider, note, row.id);
    const task = core.getRow(row.hitl_item_id, { includeDeleted: true });
    const nextTaskStatus = decision === "approved" ? "in_progress" : "cancelled";
    if (task && task.status !== nextTaskStatus) {
      updateTaskStatus(row.hitl_item_id, {
        fromStatus: task.status, toStatus: nextTaskStatus,
        kind: decision === "approved" ? "approval.approved" : "approval.denied",
        actor: decider, note: note ?? `approval ${decision}`, at,
      });
    }
    let targetRestored = false;
    if (decision === "denied" && row.target_item_id) {
      restoreApprovalParkTx({
        core, itemId: row.target_item_id, approvalId: row.id, actor: decider,
        note: note ?? `approval ${row.id} denied`, at,
      });
      const targetAfter = core.getRow(row.target_item_id, { includeDeleted: true });
      targetRestored = targetBefore?.state_json?.wait?.kind === "approval" &&
        targetAfter?.state_json?.wait?.kind !== "approval";
    }
    return { targetRestored };
  }

  function releasePoll(approval, at) {
    try { apis.admission?.release?.(approval.hitlItemId, "done", at); } catch {}
  }

  function enqueuePoll(approval, at) {
    if (!approval.ownerAgent || !["owner", "mirror"].includes(approval.stage)) return null;
    return apis.admission.enqueue({
      kind: "poll",
      itemId: approval.hitlItemId,
      harness: approval.ownerHarness || "*",
      agentId: approval.ownerAgent,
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
      const resolution = resolveApprovalOwner(store(), cleanArgs, o);
      const target = targetItemId ?? resolution.targetItemId ?? null;
      const route = resolution.ownerAgent ? ownerRouteAvailable(store(), resolution.ownerHarness) : false;
      const stage = resolution.ownerAgent && route ? "owner" : "human";
      const escalationReason = stage === "owner" ? null
        : (resolution.ownerAgent ? "no_route" : "owner_missing");
      const thresholdValue = confidenceThreshold();
      const expiresAt = stage === "owner" ? t + pollTtlMs() : null;
      const carrierStatus = stage === "owner" ? "backlog" : "ready";
      const assigneeHarness = stage === "owner" ? resolution.ownerHarness : HUMAN_HARNESS;
      const assigneeAgent = stage === "owner" ? resolution.ownerAgent : HUMAN_AGENT;

      db.exec("BEGIN IMMEDIATE");
      let eventId = null;
      try {
        const duplicate = rawPending(fingerprint);
        if (duplicate) {
          throw approvalError(
            "approval_pending",
            `approval ${duplicate.id} is already pending`,
            { approvalId: duplicate.id, approval: rowView(duplicate) },
          );
        }
        if (target) assertApprovalTargetParkable(core, target);
        const title = `Approval: ${tool}`;
        const ownerLine = stage === "owner"
          ? `Owner poll: ${resolution.ownerAgent} (harness ${resolution.ownerHarness}) must answer via backlog_poll_get/backlog_poll_answer with confidence ${thresholdValue} threshold.`
          : `Escalated to human: ${escalationReason}.`;
        const description = [
          `Tool approval request for ${tool}.`,
          `Origin: ${o.harness}:${o.agent}:${o.session}`,
          `Target: ${target ?? "(none)"}`,
          `Args: ${argsJson}`,
          ownerLine,
          ...(stage === "human" ? [`Decide with: winch hitl resolve ${hitlItemId} --approve|--deny [--note <text>]`] : []),
        ].join("\n");
        db.prepare(`
          INSERT INTO items(id, kind, parent_id, child_key, visit_seq, title, description, acceptance,
                            priority, size, owner_team, created_by, execution_kind, execution_args, created_at)
          VALUES (?, 'task', ?, NULL, 0, ?, ?, NULL, 50, NULL, NULL, NULL, 'approval', '{}', ?)
        `).run(hitlItemId, target, title, description, t);
        db.prepare(`
          INSERT INTO item_state(item_id, revision, status, state_json, assignee_harness, assignee_agent,
                                 updated_at, closed_at, deleted_at)
          VALUES (?, 0, ?, '{}', ?, ?, ?, NULL, NULL)
        `).run(hitlItemId, carrierStatus, assigneeHarness, assigneeAgent, t);
        db.prepare(`
          INSERT INTO tool_approvals(
            id, fingerprint, tool_name, args_json, args_hash,
            origin_harness, origin_agent, origin_session,
            target_item_id, hitl_item_id, server_id, status,
            stage, owner_agent, owner_harness, confidence_threshold,
            escalation_reason, escalated_at, expires_at,
            requested_at, decided_at, decider, decision_note, consumed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)
        `).run(
          approvalId, fingerprint, tool, argsJson, hash,
          o.harness, o.agent, o.session,
          target, hitlItemId, server, stage,
          resolution.ownerAgent ?? null, resolution.ownerAgent ? resolution.ownerHarness : null,
          thresholdValue, escalationReason, stage === "human" ? t : null, expiresAt, t,
        );
        eventId = appendEvent({
          itemId: hitlItemId,
          fromStatus: null,
          toStatus: carrierStatus,
          kind: stage === "owner" ? "approval.polled" : "approval.escalated",
          actor: o.agent,
          note: stage === "owner"
            ? `owner poll for approval ${approvalId} (${tool})`
            : `approval ${approvalId} escalated to human: ${escalationReason}`,
          at: t,
        });
        if (target) {
          parkForApprovalTx({
            core,
            itemId: target,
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
      const created = rowView(raw(approvalId));
      if (created?.stage === "owner") {
        apis.admission.enqueue({
          kind: "poll", itemId: hitlItemId, harness: resolution.ownerHarness,
          agentId: resolution.ownerAgent, eventId, at: t,
        });
      }
      return created;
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

    list({ status = null, toolName = null, stage = null } = {}) {
      const where = [];
      const args = [];
      if (status) { where.push("status=?"); args.push(status); }
      if (toolName) { where.push("tool_name=?"); args.push(toolName); }
      if (stage) { where.push("stage=?"); args.push(stage); }
      const sql = `SELECT * FROM tool_approvals${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY requested_at ASC, id ASC`;
      return db.prepare(sql).all(...args).map(rowView);
    },

    stats({ since = null } = {}) {
      const t = since == null ? null : Number(since);
      if (t != null && !Number.isFinite(t)) {
        throw approvalError("approval_invalid", "since must be a finite epoch millisecond number");
      }
      const rows = db.prepare(`
        SELECT status, stage, escalation_reason, human_decision,
               human_decided_at, escalated_at, requested_at
          FROM tool_approvals
         ${t == null ? "" : "WHERE requested_at >= ?"}
      `).all(...(t == null ? [] : [t]));
      const status = { pending: 0, approved: 0, denied: 0 };
      const escalationReasons = {};
      const humanDecisions = { approved: 0, denied: 0 };
      const resolutionDurations = [];
      let pendingHuman = 0;
      let explicitOwner = 0;
      let lowConfidence = 0;
      let riskGate = 0;
      let deniedTotal = 0;
      let deniedByOwner = 0;
      let deniedAfterEscalation = 0;
      for (const row of rows) {
        status[row.status] = (status[row.status] ?? 0) + 1;
        if (row.status === "pending" && row.stage === "human") pendingHuman++;
        if (row.escalation_reason) {
          escalationReasons[row.escalation_reason] = (escalationReasons[row.escalation_reason] ?? 0) + 1;
          if (row.escalation_reason === "owner_escalated") explicitOwner++;
          if (row.escalation_reason === "low_confidence") lowConfidence++;
          if (row.escalation_reason === "risk_gate") riskGate++;
        }
        if (row.human_decision === "approved" || row.human_decision === "denied") {
          humanDecisions[row.human_decision]++;
        }
        if (row.human_decided_at != null) {
          const start = row.escalated_at ?? row.requested_at;
          if (Number.isFinite(row.human_decided_at) && Number.isFinite(start) && row.human_decided_at >= start) {
            resolutionDurations.push(row.human_decided_at - start);
          }
        }
        if (row.status === "denied") {
          deniedTotal++;
          if (row.escalation_reason == null) deniedByOwner++;
          else deniedAfterEscalation++;
        }
      }
      const sorted = [...resolutionDurations].sort((a, b) => a - b);
      const avgMs = sorted.length
        ? Math.round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length)
        : null;
      const medianMs = sorted.length
        ? (sorted.length % 2
          ? sorted[(sorted.length - 1) / 2]
          : Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2))
        : null;
      return {
        total: rows.length,
        since: t,
        status,
        pendingHuman,
        escalations: {
          reasons: escalationReasons,
          explicitOwner,
          lowConfidence,
          riskGate,
        },
        humanDecisions,
        denials: {
          total: deniedTotal,
          owner: deniedByOwner,
          afterEscalation: deniedAfterEscalation,
        },
        humanResolutionMs: {
          count: sorted.length,
          avgMs,
          medianMs,
        },
      };
    },

    answer({ approvalId, agent, decision, confidence = null, note = null, needsHuman = false, at = null } = {}) {
      const decided = normalizeDecision(decision);
      const who = String(agent ?? "").trim();
      if (!who) throw approvalError("approval_invalid", "poll answer requires the owner agent");
      const t = at ?? now();
      const decisionNote = note == null ? null : String(note);
      let out;
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = raw(approvalId);
        if (!row) throw approvalError("approval_not_found", `approval not found: ${approvalId}`);
        if (row.status !== "pending") {
          throw approvalError("approval_already_decided", `approval ${approvalId} is already ${row.status}`, { approval: rowView(row) });
        }
        if (row.owner_agent !== who) {
          throw approvalError("approval_not_owner", `approval poll ${approvalId} belongs to ${row.owner_agent ?? "nobody"}`, { ownerAgent: row.owner_agent });
        }
        if (row.stage === "owner") {
          const explicitEscalation = decided === "escalate" || needsHuman === true;
          const conf = explicitEscalation && confidence == null
            ? null
            : normalizeConfidence(confidence);
          const storedDecision = decided === "escalate" ? null : decided;
          db.prepare(`
            UPDATE tool_approvals SET owner_decision=?, owner_confidence=?, owner_note=?, owner_answered_at=?
             WHERE id=? AND status='pending' AND stage='owner'
          `).run(storedDecision, conf, decisionNote, t, row.id);
          const thresholdValue = Number(row.confidence_threshold ?? 0);
          const updated = {
            ...row,
            owner_decision: storedDecision,
            owner_confidence: conf,
            owner_note: decisionNote,
            owner_answered_at: t,
          };
          if (explicitEscalation) {
            escalateToHumanTx({
              row: updated, reason: "owner_escalated", actor: who,
              note: decisionNote ?? `owner escalated approval ${row.id}`,
              at: t,
            });
            db.exec("COMMIT");
            out = { final: false, escalated: true, outcome: "escalated", reason: "owner_escalated", targetRestored: false };
          } else if (conf < thresholdValue) {
            escalateToHumanTx({
              row: updated, reason: "low_confidence", actor: who,
              note: `owner confidence ${conf} below ${thresholdValue}`,
              at: t,
            });
            db.exec("COMMIT");
            out = { final: false, escalated: true, outcome: "escalated", reason: "low_confidence", targetRestored: false };
          } else {
            const risk = classifyApprovalRisk({
              toolName: row.tool_name,
              args: rowView(row).args,
              capabilities: store().capability?.modules ?? null,
            });
            if (decided === "approved" && riskGateEnabled() && risk.requiresHuman) {
              escalateToHumanTx({
                row: updated, reason: "risk_gate", actor: who,
                note: decisionNote ?? `risk gate: ${risk.level} ${risk.flags.join(",")}`,
                at: t,
              });
              db.exec("COMMIT");
              out = {
                final: false,
                escalated: true,
                outcome: "escalated",
                reason: "risk_gate",
                risk,
                targetRestored: false,
              };
            } else {
              const fin = finalizeTx({ row: updated, decision: decided, decider: who, note: decisionNote, at: t });
              db.exec("COMMIT");
              out = {
                final: true,
                escalated: false,
                outcome: decided,
                reason: "owner_decision",
                risk,
                targetRestored: fin.targetRestored,
              };
            }
          }
        } else if (row.stage === "mirror") {
          if (decided === "escalate") {
            throw approvalError("approval_invalid_decision", "mirror answers must echo the human approve or deny verdict");
          }
          const expected = row.human_decision;
          if (!expected) throw approvalError("approval_invalid", `approval ${approvalId} has no human decision to mirror`);
          if (decided !== expected) {
            throw approvalError(
              "approval_decision_conflict",
              `human decided ${expected}; the owner must mirror that verdict`,
              { expected, decision: decided },
            );
          }
          const conf = confidence == null ? null : normalizeConfidence(confidence);
          db.prepare(`
            UPDATE tool_approvals SET owner_decision=?, owner_confidence=?, owner_note=?, owner_answered_at=?
             WHERE id=? AND status='pending' AND stage='mirror'
          `).run(decided, conf, decisionNote, t, row.id);
          const updated = { ...row, owner_decision: decided, owner_confidence: conf, owner_note: decisionNote, owner_answered_at: t };
          const fin = finalizeTx({
            row: updated, decision: expected, decider: row.human_decider ?? "operator",
            note: row.human_note ?? null, at: t,
          });
          db.exec("COMMIT");
          out = { final: true, escalated: false, outcome: expected, reason: "human_mirror", humanMirror: true, targetRestored: fin.targetRestored };
        } else {
          throw approvalError("approval_not_owner_stage", `approval ${approvalId} is in stage ${row.stage}, not owner/mirror`);
        }
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
      const approval = rowView(raw(approvalId));
      releasePoll(approval, t);
      return {
        ok: true,
        ...out,
        approval,
        task: core.getRow(approval.hitlItemId, { includeDeleted: true }),
      };
    },

    decide({ approvalId, decision, decider = "operator", note = null, at = null } = {}) {
      const decided = normalizeDecision(decision);
      if (decided === "escalate") {
        throw approvalError("approval_invalid_decision", "human decisions must be approved or denied");
      }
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
        if (row.stage !== "human") {
          throw approvalError(
            "approval_not_human_stage",
            `approval ${approvalId} is in stage ${row.stage}; only escalated human polls resolve here`,
            { approval: rowView(row) },
          );
        }
        const canMirror = Boolean(row.owner_agent) && ownerRouteAvailable(store(), row.owner_harness);
        db.prepare(`
          UPDATE tool_approvals SET human_decision=?, human_decider=?, human_note=?, human_decided_at=?
           WHERE id=? AND status='pending' AND stage='human'
        `).run(decided, who, decisionNote, t, row.id);
        const updated = { ...row, human_decision: decided, human_decider: who, human_note: decisionNote, human_decided_at: t };
        if (canMirror) {
          const expiresAt = t + pollTtlMs();
          db.prepare(`
            UPDATE tool_approvals SET stage='mirror', expires_at=?
             WHERE id=? AND status='pending' AND stage='human'
          `).run(expiresAt, row.id);
          const task = core.getRow(row.hitl_item_id, { includeDeleted: true });
          if (task) {
            updateCarrierAssignment(row.hitl_item_id, {
              fromStatus: task.status, status: "backlog",
              harness: row.owner_harness, agent: row.owner_agent,
              kind: "approval.mirror_requested", actor: who,
              note: `human decided ${decided}; re-waking owner ${row.owner_agent}`,
              at: t,
            });
          }
          const mirrored = { ...updated, stage: "mirror", expires_at: expiresAt };
          // Enqueue after commit; the previous owner poll (if any) was ended by
          // the escalation path or is released below.
          out = { mirrorRequired: true, reWoken: { agent: row.owner_agent, harness: row.owner_harness }, targetRestored: false };
          db.exec("COMMIT");
          releasePoll(rowView(mirrored), t);
          const wake = enqueuePoll(rowView(mirrored), t);
          out.reWoken.admissionId = wake?.id ?? null;
          out.targetRestored = false;
        } else {
          const fin = finalizeTx({ row: updated, decision: decided, decider: who, note: decisionNote, at: t });
          db.exec("COMMIT");
          out = { mirrorRequired: false, reWoken: null, targetRestored: fin.targetRestored };
        }
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
      return {
        ok: true,
        ...out,
        approval: rowView(raw(approvalId)),
        task: core.getRow(raw(approvalId).hitl_item_id, { includeDeleted: true }),
      };
    },

    expire({ approvalId, at = null } = {}) {
      const t = at ?? now();
      db.exec("BEGIN IMMEDIATE");
      let out;
      try {
        const row = raw(approvalId);
        if (!row || row.status !== "pending" || !["owner", "mirror"].includes(row.stage) ||
            row.expires_at == null || row.expires_at > t) {
          db.exec("ROLLBACK");
          return { changed: false, approval: rowView(row) };
        }
        if (row.stage === "owner") {
          escalateToHumanTx({
            row, reason: "ttl", actor: "system",
            note: `owner poll timed out after ${pollTtlMs()}ms`,
            at: t,
          });
          const approval = rowView(raw(row.id));
          db.exec("COMMIT");
          releasePoll(approval, t);
          return { changed: true, final: false, escalated: true, reason: "ttl", approval };
        }
        if (!row.human_decision) {
          db.exec("ROLLBACK");
          return { changed: false, approval: rowView(row) };
        }
        const fin = finalizeTx({
          row, decision: row.human_decision, decider: row.human_decider ?? "operator",
          note: row.human_note ?? null, at: t,
        });
        out = {
          changed: true, final: true, escalated: false, reason: "ttl",
          outcome: row.human_decision, targetRestored: fin.targetRestored,
        };
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
      const approval = rowView(raw(approvalId));
      releasePoll(approval, t);
      return {
        ok: true, ...out, approval,
        task: core.getRow(approval.hitlItemId, { includeDeleted: true }),
      };
    },

    expireStale({ at = null } = {}) {
      const t = at ?? now();
      const rows = db.prepare(`
        SELECT id FROM tool_approvals
         WHERE status='pending' AND stage IN ('owner','mirror')
           AND expires_at IS NOT NULL AND expires_at <= ?
         ORDER BY requested_at ASC, id ASC
      `).all(t);
      const out = [];
      for (const row of rows) {
        const result = api.expire({ approvalId: row.id, at: t });
        if (result.changed) out.push(result);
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
