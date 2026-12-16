// permission-prompt.js — the MCP permission host used by Claude's
// --permission-prompt-tool. Permissions and AskUserQuestion polls share the
// hitl_requests queue; the wait is indefinite while ownership is live.

import crypto from "node:crypto";
import { resolveRequestConfig } from "../config.js";

function textResult(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function field(args, ...names) {
  for (const name of names) {
    if (args?.[name] !== undefined) return args[name];
  }
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function allowDecision(input) {
  return { behavior: "allow", updatedInput: input };
}

function denyDecision(message, interrupt = false) {
  return { behavior: "deny", message, interrupt: Boolean(interrupt) };
}

export function decisionForRequest(row) {
  if (!row) return denyDecision("winch: permission request is missing", false);
  if (row.status === "cancelled") {
    return denyDecision(row.decision_note || "winch: stale ownership — stop working on this item.", true);
  }
  if (row.kind === "permission") {
    let input = {};
    try { input = JSON.parse(row.tool_input_json); } catch { input = {}; }
    if (row.status === "allowed") return allowDecision(input);
    if (row.status === "denied") {
      return denyDecision(row.decision_note || "winch: permission denied by operator", Boolean(row.interrupt));
    }
    return denyDecision("winch: permission request was not decided", false);
  }
  let payload = { answers: {} };
  try { payload = JSON.parse(row.response_json ?? "{}"); } catch { payload = { answers: {} }; }
  let input = {};
  try { input = JSON.parse(row.tool_input_json); } catch { input = {}; }
  const updatedInput = {
    ...input,
    questions: Array.isArray(input?.questions) ? input.questions : input?.questions,
    answers: payload.answers ?? {},
  };
  if (payload.response !== undefined) updatedInput.response = payload.response;
  return allowDecision(updatedInput);
}

export function createPermissionPromptHandler({ store, logger }) {
  async function handle(args, identity, meta = null) {
    const cfg = resolveRequestConfig(store.config, meta);
    const toolName = typeof field(args, "tool_name", "toolName") === "string"
      ? String(field(args, "tool_name", "toolName")).trim()
      : "";
    const rawInput = field(args, "input", "tool_input");
    const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
    if (!toolName) return textResult(denyDecision("winch: permission request is missing tool_name", false));
    const providedUseId = field(args, "tool_use_id", "toolUseId");
    const toolUseId = typeof providedUseId === "string" && providedUseId.trim()
      ? providedUseId.trim()
      : `pp-${crypto.randomUUID()}`;
    const kind = toolName === "AskUserQuestion" ? "poll" : "permission";
    let opened;
    try {
      opened = store.hitl.open({
        kind,
        harness: identity.harness,
        agentId: identity.agent,
        externalSessionId: identity.session,
        consumerId: identity.consumer,
        itemId: field(args, "item_id", "itemId") ?? null,
        attemptId: field(args, "attempt_id", "attemptId") ?? null,
        admissionId: field(args, "admission_id", "admissionId") ?? null,
        attemptNo: field(args, "attempt_no", "attemptNo") ?? null,
        toolUseId,
        toolName,
        input,
      });
    } catch (err) {
      logger?.warn?.(`winch: permission_prompt open failed: ${err?.message ?? err}`);
      return textResult(denyDecision(`winch: permission request failed: ${err?.message ?? err}`, false));
    }
    if (!opened?.ok) {
      return textResult(denyDecision(opened?.message ?? "winch: claim or accept the wake before requesting tools", false));
    }
    if (opened.immediate || opened.request.consumed_at != null) {
      return textResult(decisionForRequest(opened.request));
    }
    const id = opened.request.id;
    const pollMs = Math.max(10, Number(cfg.hitlPollMs) || 250);
    const heartbeatMs = Math.max(10, Number(cfg.hitlHeartbeatMs) || 10000);
    let nextHeartbeat = Date.now() + heartbeatMs;
    for (;;) {
      try {
        if (Date.now() >= nextHeartbeat) {
          const beat = store.hitl.heartbeat({ id });
          if (!beat.ok && beat.reason === "stale_ownership") {
            return textResult(denyDecision(beat.message || "winch: stale ownership — stop working on this item.", true));
          }
          if (!beat.ok && beat.reason === "not_found") {
            return textResult(denyDecision("winch: permission request disappeared", false));
          }
          nextHeartbeat = Date.now() + heartbeatMs;
          if (beat.ok && beat.request && beat.request.status !== "pending") {
            const taken = store.hitl.takeDecision({ id });
            return textResult(decisionForRequest(taken.request ?? beat.request));
          }
        }
        const row = store.hitl.get(id);
        if (!row) return textResult(denyDecision("winch: permission request disappeared", false));
        if (row.status !== "pending") {
          const taken = store.hitl.takeDecision({ id });
          if (taken.state === "consumed") {
            return textResult(denyDecision("winch: permission request was already consumed", true));
          }
          return textResult(decisionForRequest(taken.request ?? row));
        }
      } catch (err) {
        logger?.warn?.(`winch: permission_prompt wait failed: ${err?.message ?? err}`);
      }
      await sleep(pollMs);
    }
  }
  return { handle };
}

export const PERMISSION_PROMPT_DEF = {
  name: "permission_prompt",
  description:
    "Winch host permission prompt. Handles unresolved Claude tool permissions and AskUserQuestion polls through the winch HITL queue.",
  inputSchema: {
    type: "object",
    additionalProperties: true,
    properties: {
      tool_name: { type: "string" },
      input: { type: "object" },
      tool_use_id: { type: "string" },
    },
  },
};
