// poll.js — epic-owner approval polls: list/read pending polls and answer with
// approve/deny + confidence. Low confidence escalates to a human; after a
// human decision the owner is re-woken in mirror stage and must echo it.

import { ok, err } from "./shared.js";
import { notifyApprovalDecision } from "../approvals/runtime.js";

function pollView(row) {
  const mirror = row.stage === "mirror";
  return {
    approvalId: row.id,
    itemId: row.hitlItemId,
    tool: row.toolName,
    toolName: row.toolName,
    args: row.args,
    origin: row.origin,
    targetItemId: row.targetItemId,
    status: row.status,
    stage: row.stage,
    ownerAgent: row.ownerAgent,
    ownerHarness: row.ownerHarness,
    confidenceThreshold: row.confidenceThreshold,
    expiresAt: row.expiresAt,
    requestedAt: row.requestedAt,
    ownerDecision: row.ownerDecision,
    ownerConfidence: row.ownerConfidence,
    ownerNote: row.ownerNote,
    ownerAnsweredAt: row.ownerAnsweredAt,
    humanDecision: row.humanDecision,
    humanDecider: row.humanDecider,
    humanNote: row.humanNote,
    humanDecidedAt: row.humanDecidedAt,
    escalationReason: row.escalationReason,
    escalatedAt: row.escalatedAt,
    decidedAt: row.decidedAt,
    decider: row.decider,
    decisionNote: row.decisionNote,
    consumedAt: row.consumedAt,
    instructions: row.stage === "mirror"
      ? "A human already decided this poll. Call backlog_poll_answer with the same decision; the human verdict is binding."
      : row.stage === "human"
        ? "Escalated to a human; wait for their decision and the mirror wake."
        : `Call backlog_poll_answer with decision approve or deny and confidence 0..1; below ${row.confidenceThreshold} escalates to a human.`,
  };
}

function resolvePoll(store, args) {
  const approvalId = typeof args?.approvalId === "string" ? args.approvalId.trim() : "";
  const itemId = typeof args?.itemId === "string" ? args.itemId.trim() : "";
  if (!approvalId && !itemId) return null;
  const byId = approvalId ? store.approval.get(approvalId) : null;
  const byItem = itemId ? store.approval.getByHitlItemId(itemId) : null;
  if (approvalId && itemId) {
    if (!byId || !byItem || byId.id !== byItem.id) return null;
    return byId;
  }
  return byId ?? byItem;
}

function pollError(e, approvalId = null) {
  return err(`backlog poll: ${e?.message ?? e}`, e?.code ?? "poll_failed", {
    approvalId: e?.approvalId ?? approvalId,
    ownerAgent: e?.ownerAgent ?? null,
    expected: e?.expected ?? null,
  });
}

export function createPollTools({ store, logger }) {
  return {
    async backlog_poll_list(args, identity) {
      try {
        const rows = store.approval.list({ status: "pending" })
          .filter((row) => row.ownerAgent === identity.agent && ["owner", "mirror"].includes(row.stage));
        return ok(JSON.stringify({ ok: true, polls: rows.map(pollView) }), { status: "ok", agentId: identity.agent });
      } catch (e) {
        logger?.warn?.(`backlog_poll_list failed: ${e?.message}`);
        return err(`backlog_poll_list failed: ${e?.message}`, "error");
      }
    },

    async backlog_poll_get(args, identity) {
      const row = resolvePoll(store, args);
      if (!row) return err("backlog_poll_get: poll not found", "not_found");
      if (row.ownerAgent !== identity.agent) {
        return err(`backlog_poll_get: poll ${row.id} belongs to ${row.ownerAgent ?? "nobody"}`, "approval_not_owner", {
          approvalId: row.id,
          ownerAgent: row.ownerAgent,
        });
      }
      return ok(JSON.stringify({ ok: true, poll: pollView(row) }), { status: "ok", agentId: identity.agent });
    },

    async backlog_poll_answer(args, identity) {
      const row = resolvePoll(store, args);
      if (!row) return err("backlog_poll_answer: poll not found", "not_found");
      let result;
      try {
        result = store.approval.answer({
          approvalId: row.id,
          agent: identity.agent,
          decision: args?.decision,
          confidence: args?.confidence,
          note: args?.note ?? null,
        });
      } catch (e) {
        if (["approval_not_found", "approval_invalid_decision", "approval_invalid_confidence"].includes(e?.code)) {
          return err(`backlog_poll_answer: ${e?.message ?? e}`, e.code, { approvalId: row.id });
        }
        return pollError(e, row.id);
      }
      const notify = result.final
        ? await notifyApprovalDecision({ store, approvalId: row.id, serverId: result.approval.serverId })
        : null;
      const payload = {
        ok: true,
        approvalId: row.id,
        itemId: result.approval.hitlItemId,
        final: result.final,
        escalated: result.escalated,
        outcome: result.outcome,
        reason: result.reason ?? null,
        stage: result.approval.stage,
        status: result.approval.status,
        decision: result.approval.status,
        confidence: result.approval.ownerConfidence,
        threshold: result.approval.confidenceThreshold,
        ownerDecision: result.approval.ownerDecision,
        humanDecision: result.approval.humanDecision,
        humanMirror: result.humanMirror ?? false,
        decider: result.approval.decider,
        note: result.approval.decisionNote,
        targetRestored: Boolean(result.targetRestored),
        ...(notify ? { notify } : {}),
        ...(notify && !notify.ok ? { warning: { code: "notify_failed", message: notify.message ?? notify.reason ?? "notify failed" } } : {}),
      };
      return ok(JSON.stringify(payload), { status: "ok", agentId: identity.agent, approvalId: row.id });
    },
  };
}
