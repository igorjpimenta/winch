// permission-prompt.js — the MCP permission host used by Claude's
// --permission-prompt-tool. Permissions and AskUserQuestion polls share the
// hitl_requests queue; the wait is indefinite while ownership is live.

import crypto from "node:crypto";
import { resolveRequestConfig } from "../config.js";
import { decisionForRequest, denyDecision, waitForHitlDecision } from "./hitl-wait.js";

export { decisionForRequest };

function textResult(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function field(args, ...names) {
  for (const name of names) {
    if (args?.[name] !== undefined) return args[name];
  }
  return undefined;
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
    const decision = await waitForHitlDecision({ store, id: opened.request.id, cfg, logger });
    return textResult(decision);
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
