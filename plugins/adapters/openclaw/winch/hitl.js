// hitl.js — OpenClaw wake-child permission gate. Tools named in hitlTools are
// opened as winch permission rows from before_tool_call and wait for the
// operator, bounded by the host hook budget; timeout or loss fails closed.
// OpenClaw exposes no hook for native ask_user or host approvals, so those
// stay in the host UI.

import { isWinchTool } from "./meta.js";
import { DEFAULT_DISPATCH_URL } from "./dispatch.js";

// OpenClaw's clampTimerTimeoutMs caps hook timers at 2147e6 ms; stay below it
// so the local fail-closed timer fires before the host race.
const MAX_HOOK_TIMEOUT_MS = 2_147_000_000;

export function isWakeChild(env = process.env) {
  return Boolean(
    String(env?.WINCH_WAKE_SESSION_ID ?? "").trim()
    || String(env?.WINCH_WAKE_ITEM_ID ?? "").trim(),
  );
}

export function normalizeHitlTools(raw) {
  const list = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split(",") : []);
  return list.map((value) => String(value ?? "").trim()).filter(Boolean);
}

export function matchesHitlTool(patterns, toolName) {
  if (typeof toolName !== "string" || toolName === "") return false;
  for (const pattern of normalizeHitlTools(patterns)) {
    if (pattern === "*" || pattern === toolName) return true;
    if (!pattern.includes("*")) continue;
    const escaped = pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    if (new RegExp(`^${escaped}$`).test(toolName)) return true;
  }
  return false;
}

export function resolveOpenClawIdentity(event, ctx) {
  const rawAgent = ctx?.agentId ?? event?.agentId ?? null;
  const rawSession = ctx?.sessionKey ?? ctx?.sessionId ?? ctx?.runId ?? event?.sessionId ?? event?.runId ?? null;
  const agent = typeof rawAgent === "string" ? rawAgent.trim() || null : null;
  const session = typeof rawSession === "string" ? rawSession.trim() || null : null;
  return { agent, session };
}

function randomId(prefix = "oc") {
  const uuid = globalThis.crypto?.randomUUID?.()
    ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${uuid}`;
}

function authHeaders(token) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function postHitl({ baseUrl, token, path, body, signal = null, timeoutMs = null, fetchImpl = fetch }) {
  const doFetch = fetchImpl ?? fetch;
  const signals = [];
  if (signal) signals.push(signal);
  if (timeoutMs && typeof AbortSignal?.timeout === "function") signals.push(AbortSignal.timeout(timeoutMs));
  const combined = signals.length > 1 && typeof AbortSignal?.any === "function"
    ? AbortSignal.any(signals)
    : (signals[0] ?? undefined);
  const res = await doFetch(`${String(baseUrl).replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify(body),
    ...(combined ? { signal: combined } : {}),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw new Error(data?.error ?? `hitl ${path} ${res.status}`);
  return data ?? {};
}

export function createOpenClawHitl({
  cfg = {},
  harness = "openclaw",
  consumerId = null,
  env = process.env,
  logger = console,
  fetchImpl = null,
  baseUrl = env.WINCH_DISPATCH_URL || DEFAULT_DISPATCH_URL,
  token = String(env.WINCH_DISPATCH_TOKEN ?? "").trim() || null,
  timeoutMs = null,
} = {}) {
  const patterns = normalizeHitlTools(cfg.hitlTools);
  const enabled = env.WINCH_HITL_ENABLED !== "0"
    && cfg.hitlEnabled !== false
    && isWakeChild(env)
    && patterns.length > 0;
  const requestedTimeout = timeoutMs ?? cfg.hitlTimeoutMs ?? MAX_HOOK_TIMEOUT_MS;
  const numericTimeout = Number(requestedTimeout);
  const effectiveTimeoutMs = Number.isFinite(numericTimeout) && numericTimeout > 0
    ? Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(1000, Math.floor(numericTimeout)))
    : MAX_HOOK_TIMEOUT_MS;
  const doFetch = (input, init) => (fetchImpl ?? fetch)(input, init);
  const post = (path, body, options = {}) => postHitl({
    baseUrl,
    token,
    path,
    body,
    fetchImpl: doFetch,
    ...options,
  });
  const cancelRow = (id, note) => {
    if (!id) return Promise.resolve();
    return post("/hitl/cancel", { id, note }, { timeoutMs: 2000 }).catch(() => {});
  };

  async function gateToolCall(event, ctx) {
    if (!enabled) return undefined;
    const toolName = event?.toolName ?? ctx?.toolName;
    if (typeof toolName !== "string" || toolName === "") return undefined;
    if (isWinchTool(toolName) || toolName === "ask_user") return undefined;
    if (!matchesHitlTool(patterns, toolName)) return undefined;

    const identity = resolveOpenClawIdentity(event, ctx);
    const toolUseId = typeof event?.toolCallId === "string" && event.toolCallId.trim()
      ? event.toolCallId.trim()
      : randomId("oc-tool");
    const input = event?.params && typeof event.params === "object" && !Array.isArray(event.params)
      ? event.params
      : {};

    const controller = new AbortController();
    let timedOut = false;
    let hostAborted = false;
    const onHostAbort = () => {
      hostAborted = true;
      controller.abort();
    };
    if (ctx?.abortSignal) {
      if (ctx.abortSignal.aborted) onHostAbort();
      else ctx.abortSignal.addEventListener("abort", onHostAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, effectiveTimeoutMs - 500));
    timer.unref?.();

    let openedId = null;
    let decision = null;
    try {
      const opened = await post("/hitl/open", {
        kind: "permission",
        harness,
        agentId: identity.agent,
        externalSessionId: identity.session,
        consumerId,
        toolUseId,
        toolName,
        input,
      }, { signal: controller.signal });
      if (opened?.id) openedId = opened.id;
      if (opened?.immediate) {
        decision = opened.decision ?? null;
      } else if (opened?.id) {
        const waited = await post("/hitl/wait", { id: opened.id }, { signal: controller.signal });
        decision = waited?.decision ?? null;
      } else {
        decision = { behavior: "deny", message: "winch: permission request failed", interrupt: false };
      }
    } catch (err) {
      if (timedOut) {
        await cancelRow(openedId, "winch: permission request timed out waiting for host hook");
        return {
          block: true,
          blockReason: "winch: permission request timed out waiting for operator decision",
        };
      }
      if (hostAborted) {
        await cancelRow(openedId, "winch: host tool call aborted");
        return { block: true, blockReason: "winch: permission request aborted" };
      }
      logger?.warn?.(`winch: permission bridge failed: ${err?.message ?? err}`);
      await cancelRow(openedId, "winch: host permission wait failed");
      return {
        block: true,
        blockReason: `winch: permission request failed: ${err?.message ?? err}`,
      };
    } finally {
      clearTimeout(timer);
      if (ctx?.abortSignal) ctx.abortSignal.removeEventListener?.("abort", onHostAbort);
    }

    if (decision?.behavior === "allow") return undefined;
    return {
      block: true,
      blockReason: decision?.message || "winch: permission denied by operator",
    };
  }

  return {
    enabled,
    patterns,
    timeoutMs: effectiveTimeoutMs,
    gateToolCall,
  };
}
