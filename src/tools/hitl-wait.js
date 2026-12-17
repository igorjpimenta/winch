// hitl-wait.js — shared HITL decision formatting and waiter loop. Used by
// Claude's MCP permission host and the HTTP bridge the OpenCode/OpenClaw
// adapters call, so ownership loss and one-shot consumption stay identical.

function sleep(ms, signal = null) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export function allowDecision(input) {
  return { behavior: "allow", updatedInput: input };
}

export function denyDecision(message, interrupt = false) {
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

export async function waitForHitlDecision({ store, id, cfg = store.config ?? {}, logger = null, signal = null }) {
  const pollMs = Math.max(10, Number(cfg.hitlPollMs) || 250);
  const heartbeatMs = Math.max(10, Number(cfg.hitlHeartbeatMs) || 10000);
  let nextHeartbeat = Date.now() + heartbeatMs;
  for (;;) {
    if (signal?.aborted) return null;
    try {
      if (Date.now() >= nextHeartbeat) {
        const beat = store.hitl.heartbeat({ id });
        if (!beat.ok && beat.reason === "stale_ownership") {
          return denyDecision(beat.message || "winch: stale ownership — stop working on this item.", true);
        }
        if (!beat.ok && beat.reason === "not_found") {
          return denyDecision("winch: permission request disappeared", false);
        }
        nextHeartbeat = Date.now() + heartbeatMs;
        if (beat.ok && beat.request && beat.request.status !== "pending") {
          const taken = store.hitl.takeDecision({ id });
          return decisionForRequest(taken.request ?? beat.request);
        }
      }
      const row = store.hitl.get(id);
      if (!row) return denyDecision("winch: permission request disappeared", false);
      if (row.status !== "pending") {
        const taken = store.hitl.takeDecision({ id });
        if (taken.state === "consumed") {
          return denyDecision("winch: permission request was already consumed", true);
        }
        return decisionForRequest(taken.request ?? row);
      }
    } catch (err) {
      logger?.warn?.(`winch: permission_prompt wait failed: ${err?.message ?? err}`);
    }
    await sleep(pollMs, signal);
  }
}
