// hitl.js — unified permission/poll gate. Ownership is proven before a
// request row exists; waiters heartbeat liveness; dead-waiter rows stay
// decidable and later equal requests take over the pending row or consume a
// resolved decision once.

import crypto from "node:crypto";
import { newHitlId } from "./ids.js";

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalValue(value[key]);
    return out;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value ?? null));
}

export function promptFingerprint(toolName, input) {
  return crypto.createHash("sha256").update(`${toolName}\0${canonicalJson(input)}`).digest("hex");
}

function optionLabel(option) {
  if (typeof option === "string") return option;
  if (option && typeof option === "object" && typeof option.label === "string") return option.label;
  return null;
}

export function validatePollAnswers(input, answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    const err = new Error("answers must be a JSON object");
    err.code = "bad_answers";
    throw err;
  }
  const questions = Array.isArray(input?.questions) ? input.questions : null;
  if (!questions || questions.length === 0) {
    const err = new Error("poll request has no questions payload");
    err.code = "bad_request";
    throw err;
  }
  const byQuestion = new Map();
  for (const q of questions) {
    const text = typeof q === "string" ? q : (q?.question ?? q?.text ?? q?.header);
    if (typeof text === "string" && text !== "") {
      byQuestion.set(text, q);
      if (typeof q?.header === "string" && q.header !== "" && !byQuestion.has(q.header)) byQuestion.set(q.header, q);
    }
    if (typeof q?.key === "string" && q.key !== "" && !byQuestion.has(q.key)) byQuestion.set(q.key, q);
  }
  const out = {};
  for (const [key, raw] of Object.entries(answers)) {
    if (!byQuestion.has(key)) {
      const err = new Error(`unknown question: ${key}`);
      err.code = "bad_answers";
      throw err;
    }
    const q = byQuestion.get(key);
    const options = Array.isArray(q?.options) ? q.options.map(optionLabel).filter(Boolean) : [];
    const values = Array.isArray(raw) ? raw : [raw];
    if (values.length === 0 || values.some((v) => typeof v !== "string" || v.trim() === "")) {
      const err = new Error(`answer for ${JSON.stringify(key)} must be a non-empty string or string array`);
      err.code = "bad_answers";
      throw err;
    }
    if (options.length > 0 && q?.custom !== true) {
      for (const v of values) {
        if (!options.includes(v)) {
          const err = new Error(`answer ${JSON.stringify(v)} for ${JSON.stringify(key)} is not an offered option`);
          err.code = "bad_answers";
          throw err;
        }
      }
    }
    out[key] = raw;
  }
  return out;
}

export function createHitlApi({ core }) {
  const { db, cfg, now } = core;
  const leaseMs = () => Math.max(cfg.dispatchConsumerTtlMs ?? 90000, cfg.dispatchOfferMs ?? 120000);

  const get = (id) => db.prepare("SELECT * FROM hitl_requests WHERE id=?").get(id) ?? null;

  function list({ kind = null, status = null, itemId = null, agentId = null, waiterLost = null, limit = null } = {}) {
    const where = [];
    const args = [];
    if (kind != null) { where.push("kind=?"); args.push(kind); }
    if (status != null) { where.push("status=?"); args.push(status); }
    if (itemId != null) { where.push("item_id=?"); args.push(itemId); }
    if (agentId != null) { where.push("agent_id=?"); args.push(agentId); }
    if (waiterLost === true) where.push("waiter_lost_at IS NOT NULL");
    if (waiterLost === false) where.push("waiter_lost_at IS NULL");
    const sql = `SELECT * FROM hitl_requests${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
                  ORDER BY created_at DESC, id DESC${limit ? " LIMIT ?" : ""}`;
    return limit ? db.prepare(sql).all(...args, limit) : db.prepare(sql).all(...args);
  }

  function ownershipFailure(message, extra = {}) {
    return { ok: false, reason: "not_owned", message, ...extra };
  }

  function verifyOwnership({ harness, agentId, externalSessionId, consumerId = null, itemId = null, attemptId = null, admissionId = null, attemptNo = null }) {
    if (!harness || !agentId || !externalSessionId) {
      return ownershipFailure("unresolved caller identity");
    }
    const alias = db.prepare(`
      SELECT * FROM work_session_external_ids
       WHERE harness=? AND agent_id=? AND external_session_id=?
    `).get(harness, agentId, externalSessionId);
    if (!alias) return ownershipFailure("claim or accept the wake before requesting tools");
    const sessionId = alias.session_id;
    const ws = db.prepare("SELECT * FROM work_sessions WHERE id=?").get(sessionId);
    if (!ws) return ownershipFailure("claim or accept the wake before requesting tools");
    if (itemId && itemId !== ws.item_id) {
      return ownershipFailure("session is not bound to that item");
    }
    const effectiveItemId = ws.item_id;

    const liveAttempt = db.prepare(`
      SELECT * FROM attempts WHERE item_id=? AND ended_at IS NULL
       ORDER BY attempt_no DESC LIMIT 1
    `).get(effectiveItemId);
    if (liveAttempt && liveAttempt.session_id === sessionId && (liveAttempt.status === "claimed" || liveAttempt.status === "running")) {
      if (attemptId && attemptId !== liveAttempt.id) {
        return ownershipFailure("claim or accept the wake before requesting tools");
      }
      let resolvedAdmissionId = admissionId || null;
      if (!resolvedAdmissionId) {
        const adm = db.prepare(`
          SELECT q.id FROM admission_queue q
           WHERE q.item_id=? AND q.harness=? AND q.ended_at IS NULL
             AND q.status IN ('offered','accepted','active')
           ORDER BY q.created_at DESC LIMIT 1
        `).get(effectiveItemId, harness);
        resolvedAdmissionId = adm?.id ?? null;
      }
      return {
        ok: true,
        mode: "task",
        itemId: effectiveItemId,
        sessionId,
        attemptId: liveAttempt.id,
        admissionId: resolvedAdmissionId,
      };
    }

    if (typeof harness === "string" && harness !== "") {
      const params = [effectiveItemId, harness, agentId];
      let sql = `
        SELECT q.id AS admission_id, q.item_id, aa.attempt_no, aa.active_consumer_id
          FROM admission_queue q
          JOIN admission_attempts aa ON aa.admission_id=q.id AND aa.ended_at IS NULL
         WHERE q.item_id=? AND q.harness=? AND q.agent_id=?
           AND q.ended_at IS NULL AND q.status='accepted'
           AND aa.accepted_at IS NOT NULL
      `;
      if (admissionId) { sql += " AND q.id=?"; params.push(admissionId); }
      if (attemptNo != null && Number.isInteger(Number(attemptNo))) { sql += " AND aa.attempt_no=?"; params.push(Number(attemptNo)); }
      if (consumerId) { sql += " AND (aa.active_consumer_id IS NULL OR aa.active_consumer_id=?)"; params.push(consumerId); }
      sql += " ORDER BY q.created_at DESC LIMIT 1";
      const row = db.prepare(sql).get(...params);
      if (row) {
        if (ws.item_id === row.item_id && ws.harness === harness && ws.agent_id === agentId) {
          return {
            ok: true,
            mode: "planner",
            itemId: row.item_id,
            sessionId,
            attemptId: null,
            admissionId: row.admission_id,
            attemptNo: row.attempt_no,
            activeConsumerId: row.active_consumer_id ?? null,
          };
        }
      }
    }

    return ownershipFailure("claim or accept the wake before requesting tools");
  }

  function open({ kind, harness, agentId, externalSessionId, consumerId = null, itemId = null, attemptId = null, admissionId = null, attemptNo = null, toolUseId = "", toolName = "", input = {}, at = null }) {
    if (kind !== "permission" && kind !== "poll") {
      const err = new Error("kind must be permission or poll");
      err.code = "bad_request";
      throw err;
    }
    const useId = typeof toolUseId === "string" ? toolUseId.trim() : "";
    const name = typeof toolName === "string" ? toolName.trim() : "";
    if (!useId || !name) {
      const err = new Error("toolUseId and toolName are required");
      err.code = "bad_request";
      throw err;
    }
    const inputJson = JSON.stringify(input ?? {});
    const fingerprint = promptFingerprint(name, input ?? {});
    const t = at ?? now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const ownership = verifyOwnership({ harness, agentId, externalSessionId, consumerId, itemId, attemptId, admissionId, attemptNo });
      if (!ownership.ok) {
        db.exec("ROLLBACK");
        return { ok: false, reason: ownership.reason, message: ownership.message };
      }
      const effectiveAttemptId = ownership.attemptId ?? null;
      const effectiveAdmissionId = admissionId || ownership.admissionId || null;
      const existing = db.prepare(`
        SELECT * FROM hitl_requests
         WHERE harness=? AND agent_id=? AND external_session_id=? AND tool_use_id=?
      `).get(harness, agentId, externalSessionId, useId);
      if (existing) {
        if (existing.item_id !== ownership.itemId) {
          const err = new Error("tool_use_id already belongs to another item");
          err.code = "conflict";
          throw err;
        }
        db.exec("COMMIT");
        return { ok: true, request: existing, existing: true };
      }

      const oldDecision = kind === "permission"
        ? db.prepare(`
            SELECT * FROM hitl_requests
             WHERE item_id=? AND agent_id=? AND prompt_fingerprint=? AND consumed_at IS NULL
               AND kind='permission' AND status IN ('allowed','denied')
             ORDER BY decided_at ASC, created_at ASC LIMIT 1
          `).get(ownership.itemId, agentId, fingerprint)
        : db.prepare(`
            SELECT * FROM hitl_requests
             WHERE item_id=? AND agent_id=? AND prompt_fingerprint=? AND consumed_at IS NULL
               AND kind='poll' AND status='answered'
             ORDER BY decided_at ASC, created_at ASC LIMIT 1
          `).get(ownership.itemId, agentId, fingerprint);
      if (oldDecision) {
        const id = newHitlId();
        db.prepare("UPDATE hitl_requests SET consumed_at=? WHERE id=? AND consumed_at IS NULL").run(t, oldDecision.id);
        db.prepare(`
          INSERT INTO hitl_requests(
            id, kind, harness, agent_id, external_session_id, session_id, item_id,
            attempt_id, admission_id, consumer_id, tool_use_id, tool_name, tool_input_json,
            prompt_fingerprint, status, decision_note, decided_by, interrupt, response_json,
            waiter_lost_at, decided_at, consumed_at, reused_from, created_at, heartbeat_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
        `).run(
          id, kind, harness, agentId, externalSessionId, ownership.sessionId, ownership.itemId,
          effectiveAttemptId, effectiveAdmissionId, consumerId, useId, name, inputJson,
          fingerprint, oldDecision.status, oldDecision.decision_note, oldDecision.decided_by,
          oldDecision.interrupt, oldDecision.response_json, oldDecision.decided_at, t,
          oldDecision.id, t, t,
        );
        const row = get(id);
        db.exec("COMMIT");
        return { ok: true, request: row, reusedFrom: oldDecision.id, immediate: true };
      }

      const pending = db.prepare(`
        SELECT * FROM hitl_requests
         WHERE item_id=? AND agent_id=? AND tool_name=? AND prompt_fingerprint=? AND kind=?
           AND status='pending' AND waiter_lost_at IS NOT NULL
         ORDER BY created_at DESC LIMIT 1
      `).get(ownership.itemId, agentId, name, fingerprint, kind);
      if (pending) {
        db.prepare(`
          UPDATE hitl_requests
             SET harness=?, agent_id=?, external_session_id=?, session_id=?,
                 attempt_id=?, admission_id=?, consumer_id=?,
                 tool_use_id=?, tool_input_json=?, waiter_lost_at=NULL, heartbeat_at=?
           WHERE id=?
        `).run(harness, agentId, externalSessionId, ownership.sessionId,
          effectiveAttemptId, effectiveAdmissionId, consumerId,
          useId, inputJson, t, pending.id);
        const row = get(pending.id);
        db.exec("COMMIT");
        return { ok: true, request: row, takenOver: true };
      }

      const id = newHitlId();
      db.prepare(`
        INSERT INTO hitl_requests(
          id, kind, harness, agent_id, external_session_id, session_id, item_id,
          attempt_id, admission_id, consumer_id, tool_use_id, tool_name, tool_input_json,
          prompt_fingerprint, status, decision_note, decided_by, interrupt, response_json,
          waiter_lost_at, decided_at, consumed_at, reused_from, created_at, heartbeat_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, ?, ?)
      `).run(
        id, kind, harness, agentId, externalSessionId, ownership.sessionId, ownership.itemId,
        effectiveAttemptId, effectiveAdmissionId, consumerId, useId, name, inputJson,
        fingerprint, t, t,
      );
      const row = get(id);
      db.exec("COMMIT");
      return { ok: true, request: row };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function decidePermission({ id, decision, note = null, decidedBy = "operator", interrupt = false, at = null }) {
    if (decision !== "allow" && decision !== "deny") {
      const err = new Error("decision must be allow or deny");
      err.code = "bad_request";
      throw err;
    }
    const t = at ?? now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = get(id);
      if (!row) { db.exec("ROLLBACK"); return { ok: false, error: "not_found" }; }
      if (row.kind !== "permission") { db.exec("ROLLBACK"); return { ok: false, error: "wrong_kind" }; }
      if (row.status !== "pending") { db.exec("ROLLBACK"); return { ok: false, error: "not_pending", request: row }; }
      const status = decision === "allow" ? "allowed" : "denied";
      db.prepare(`
        UPDATE hitl_requests
           SET status=?, decision_note=?, decided_by=?, interrupt=?, decided_at=?
         WHERE id=? AND status='pending'
      `).run(status, note ?? null, decidedBy ?? "operator", decision === "deny" && interrupt ? 1 : 0, t, id);
      const updated = get(id);
      db.exec("COMMIT");
      return { ok: true, request: updated };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function answerPoll({ id, answers, response = null, decidedBy = "operator", at = null }) {
    const t = at ?? now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = get(id);
      if (!row) { db.exec("ROLLBACK"); return { ok: false, error: "not_found" }; }
      if (row.kind !== "poll") { db.exec("ROLLBACK"); return { ok: false, error: "wrong_kind" }; }
      if (row.status !== "pending") { db.exec("ROLLBACK"); return { ok: false, error: "not_pending", request: row }; }
      let input;
      try { input = JSON.parse(row.tool_input_json); } catch { input = null; }
      const clean = validatePollAnswers(input, answers);
      const payload = { answers: clean, ...(response !== null && response !== undefined ? { response } : {}) };
      db.prepare(`
        UPDATE hitl_requests
           SET status='answered', response_json=?, decided_by=?, decided_at=?
         WHERE id=? AND status='pending'
      `).run(JSON.stringify(payload), decidedBy ?? "operator", t, id);
      const updated = get(id);
      db.exec("COMMIT");
      return { ok: true, request: updated };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function cancel({ id, note = null, decidedBy = "system", at = null }) {
    const t = at ?? now();
    const r = db.prepare(`
      UPDATE hitl_requests SET status='cancelled', decision_note=?, decided_by=?, decided_at=?
       WHERE id=? AND status='pending'
    `).run(note ?? null, decidedBy ?? "system", t, id);
    return r.changes > 0 ? get(id) : null;
  }

  function cancelStaleRow(row, at, reason, message) {
    db.prepare(`
      UPDATE hitl_requests
         SET status='cancelled', decision_note=?, decided_by='system', decided_at=?
       WHERE id=? AND status='pending'
    `).run(reason, at, row.id);
    return { ok: false, reason: "stale_ownership", message, request: get(row.id) };
  }

  function heartbeat({ id, at = null }) {
    const t = at ?? now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = get(id);
      if (!row) { db.exec("ROLLBACK"); return { ok: false, reason: "not_found" }; }
      if (row.status !== "pending") {
        db.exec("COMMIT");
        return { ok: true, request: row };
      }
      if (row.attempt_id) {
        const attempt = db.prepare("SELECT * FROM attempts WHERE id=? AND ended_at IS NULL").get(row.attempt_id);
        if (!attempt) {
          const res = cancelStaleRow(row, t, "stale ownership", "winch: stale ownership — stop working on this item.");
          db.exec("COMMIT");
          return res;
        }
        db.prepare("UPDATE attempts SET heartbeat_at=? WHERE id=? AND ended_at IS NULL").run(t, row.attempt_id);
        db.prepare("UPDATE item_state SET updated_at=? WHERE item_id=?").run(t, row.item_id);
        if (row.admission_id && row.consumer_id) {
          db.prepare(`
            UPDATE webhook_deliveries SET delivered_at=?, updated_at=?
             WHERE admission_id=? AND consumer_id=? AND status='delivered' AND settled_at IS NULL
          `).run(t, t, row.admission_id, row.consumer_id);
        }
        if (row.consumer_id) {
          db.prepare(`
            UPDATE resume_deliveries SET handed_at=?, updated_at=?
             WHERE item_id=? AND attempt_key=? AND consumer_id=? AND settled_at IS NULL
          `).run(t, t, row.item_id, row.attempt_id, row.consumer_id);
        }
      } else if (row.admission_id) {
        const admission = db.prepare(`
          SELECT q.id, q.item_id, aa.attempt_no, aa.active_consumer_id, aa.lease_until
            FROM admission_queue q
            JOIN admission_attempts aa ON aa.admission_id=q.id AND aa.ended_at IS NULL
           WHERE q.id=? AND q.ended_at IS NULL AND q.status='accepted'
             AND aa.accepted_at IS NOT NULL
             AND (? IS NULL OR aa.active_consumer_id IS NULL OR aa.active_consumer_id = ?)
           LIMIT 1
        `).get(row.admission_id, row.consumer_id, row.consumer_id);
        if (!admission) {
          const res = cancelStaleRow(row, t, "stale ownership", "winch: stale ownership — stop working on this item.");
          db.exec("COMMIT");
          return res;
        }
        const until = t + leaseMs();
        db.prepare(`
          UPDATE admission_attempts SET lease_until=?
           WHERE admission_id=? AND attempt_no=? AND ended_at IS NULL
        `).run(until, row.admission_id, admission.attempt_no);
        if (row.consumer_id) {
          db.prepare(`
            UPDATE webhook_deliveries SET delivered_at=?, updated_at=?
             WHERE admission_id=? AND attempt_no=? AND consumer_id=?
               AND status='delivered' AND settled_at IS NULL
          `).run(t, t, row.admission_id, admission.attempt_no, row.consumer_id);
        }
      } else {
        const res = cancelStaleRow(row, t, "stale ownership", "winch: stale ownership — stop working on this item.");
        db.exec("COMMIT");
        return res;
      }
      db.prepare("UPDATE hitl_requests SET heartbeat_at=? WHERE id=? AND status='pending'").run(t, id);
      const updated = get(id);
      db.exec("COMMIT");
      return { ok: true, request: updated };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function takeDecision({ id, at = null }) {
    const t = at ?? now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = get(id);
      if (!row) { db.exec("ROLLBACK"); return { state: "missing" }; }
      if (row.status === "pending") { db.exec("COMMIT"); return { state: "pending", request: row }; }
      if (row.status === "cancelled") { db.exec("COMMIT"); return { state: "cancelled", request: row }; }
      if (row.consumed_at != null) { db.exec("COMMIT"); return { state: "consumed", request: row }; }
      db.prepare("UPDATE hitl_requests SET consumed_at=? WHERE id=? AND consumed_at IS NULL").run(t, id);
      const updated = get(id);
      db.exec("COMMIT");
      return { state: "decided", request: updated };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function markWaiterLost({ admissionId = null, itemId = null, attemptId = null, consumerId = null, at = null } = {}) {
    const t = at ?? now();
    const where = ["status='pending'", "waiter_lost_at IS NULL"];
    const args = [];
    if (admissionId) { where.push("admission_id=?"); args.push(admissionId); }
    if (itemId) { where.push("item_id=?"); args.push(itemId); }
    if (attemptId) { where.push("attempt_id=?"); args.push(attemptId); }
    if (consumerId) { where.push("(consumer_id IS NULL OR consumer_id=?)"); args.push(consumerId); }
    if (!admissionId && !itemId && !attemptId && !consumerId) return 0;
    return db.prepare(`
      UPDATE hitl_requests SET waiter_lost_at=?
       WHERE ${where.join(" AND ")}
    `).run(t, ...args).changes;
  }

  function sweepWaiters({ at = null, staleMs = null } = {}) {
    const t = at ?? now();
    const stale = staleMs ?? cfg.hitlWaiterStaleMs ?? 60000;
    return db.prepare(`
      UPDATE hitl_requests SET waiter_lost_at=?
       WHERE status='pending' AND waiter_lost_at IS NULL
         AND COALESCE(heartbeat_at, created_at) < ?
    `).run(t, t - stale).changes;
  }

  return {
    canonicalJson,
    promptFingerprint,
    get,
    list,
    verifyOwnership,
    open,
    decidePermission,
    answerPoll,
    cancel,
    heartbeat,
    takeDecision,
    markWaiterLost,
    sweepWaiters,
  };
}
