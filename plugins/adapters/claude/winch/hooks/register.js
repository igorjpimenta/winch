// In-process mod for Claude Code >= 2.1.287: captures the main agent, stamps
// the whole agent+session pair on winch MCP calls, starts the detached
// sidecar, rebinds fresh-fallback wake aliases, and reports per-turn usage.

import { resolvePluginConfig, sidecarEnvOverlay, dispatchAuthHeaders } from "../lib/config.js";
import { armsUsage, resolveAgent, stampToolCallEvent } from "../lib/identity.js";
import { remember, usageFromTurnComplete } from "../lib/usage.js";

export function register(on, options = {}) {
  const initial = resolvePluginConfig({ options });
  let harnessName = initial.harness;
  let sessionAgent = null;
  let envAgent = "";
  let sessionId = "";
  let consumerId = "";
  let instanceId = "";
  let dispatchUrl = initial.dispatchUrl;
  let token = "";
  let engaged = new Set();
  const reported = new Set();

  on("session.start", async ($, e, next) => {
    const env = {
      WINCH_HARNESS: await $.env.get("WINCH_HARNESS"),
      WINCH_CONSUMER_ID: await $.env.get("WINCH_CONSUMER_ID"),
      WINCH_EXECUTOR_ID: await $.env.get("WINCH_EXECUTOR_ID"),
      WINCH_DISPATCH_URL: await $.env.get("WINCH_DISPATCH_URL"),
      WINCH_CLAUDE_SIDECAR_PORT: await $.env.get("WINCH_CLAUDE_SIDECAR_PORT"),
      WINCH_WEBHOOK_BEARER: await $.env.get("WINCH_WEBHOOK_BEARER"),
      WINCH_DISPATCH_TOKEN: await $.env.get("WINCH_DISPATCH_TOKEN"),
      WINCH_CLAUDE_STATE_DIR: await $.env.get("WINCH_CLAUDE_STATE_DIR"),
      WINCH_CLAUDE_BIN: await $.env.get("WINCH_CLAUDE_BIN"),
      WINCH_BIN: await $.env.get("WINCH_BIN"),
    };
    envAgent = String((await $.env.get("WINCH_AGENT")) ?? "").trim();
    const wakeSessionId = String((await $.env.get("WINCH_CLAUDE_WAKE_SESSION_ID")) ?? "").trim();
    const wakeOldExternalId = String((await $.env.get("WINCH_CLAUDE_WAKE_OLD_EXTERNAL_ID")) ?? "").trim();
    const cfg = resolvePluginConfig({ options, env });
    harnessName = cfg.harness;
    dispatchUrl = cfg.dispatchUrl;
    token = String(env.WINCH_DISPATCH_TOKEN ?? "").trim();
    let currentId = "";
    try { currentId = String((await $.session.id()) ?? "").trim(); } catch { currentId = ""; }
    if (currentId) sessionId = currentId;
    const agent = resolveAgent(sessionAgent, envAgent);
    if (wakeSessionId && currentId && agent) {
      const body = {
        sessionId: wakeSessionId,
        harness: cfg.harness,
        agentId: agent,
        externalSessionId: currentId,
      };
      if (wakeOldExternalId) body.oldExternalSessionId = wakeOldExternalId;
      try {
        await $.http.fetch(`${cfg.dispatchUrl}/dispatch/rebind`, {
          method: "POST",
          headers: dispatchAuthHeaders(token),
          body: JSON.stringify(body),
        });
      } catch { /* the wake still runs; the next MCP call mints a session instead */ }
    }
    let resolved = cfg;
    try {
      const run = await $.process.run(["node", `${$.plugin.root}/lib/ensure-sidecar.js`], {
        env: sidecarEnvOverlay(cfg, env),
        timeoutMs: 8000,
      });
      if (run.exitCode === 0 && run.stdout) {
        const parsed = JSON.parse(run.stdout.trim());
        if (parsed && typeof parsed === "object") resolved = { ...cfg, ...parsed };
      }
    } catch { /* sidecar unavailability never blocks the session */ }
    consumerId = typeof resolved.consumerId === "string" ? resolved.consumerId : "";
    instanceId = typeof resolved.executorId === "string" ? resolved.executorId : "";
    if (typeof resolved.dispatchUrl === "string" && resolved.dispatchUrl) dispatchUrl = resolved.dispatchUrl;
    return next(e);
  });

  // The main-thread agent type comes from --agent / agent_type; without it we
  // fall back to WINCH_AGENT. Subagents inherit the main pair at tool.call.
  on("classic.SessionStart", async ($, e, next) => {
    if (typeof e?.session_id === "string" && e.session_id.trim()) sessionId = e.session_id.trim();
    const agentType = typeof e?.agent_type === "string" ? e.agent_type.trim() : "";
    sessionAgent = agentType || null;
    if (!sessionId) {
      try {
        const id = String((await $.session.id()) ?? "").trim();
        if (id) sessionId = id;
      } catch { /* leave session unresolved */ }
    }
    return next(e);
  });

  on("tool.call", { tool: /^mcp__(?:winch|plugin_winch_winch)__/ }, async ($, e, next) => {
    const sid = sessionId;
    const agent = resolveAgent(sessionAgent, envAgent);
    const stamped = stampToolCallEvent(e, { agent, session: sid, consumerId, instanceId });
    if (armsUsage(e) && sid) engaged.add(sid);
    return next(stamped);
  }).catch(async ($, e, next) => {
    if (next.called) return next(e);
    return { deny: "winch: identity guard failed; winch tool call refused" };
  });

  on("turn.complete", async ($, e, next) => {
    const sid = sessionId;
    if (!sid || !engaged.has(sid)) return next(e);
    const agent = resolveAgent(sessionAgent, envAgent);
    const body = usageFromTurnComplete(e, { harness: harnessName, agent, session: sid });
    if (!body) return next(e);
    const key = `${sid}:${body.turnRef ?? ""}`;
    if (!remember(reported, key)) return next(e);
    try {
      await $.http.fetch(`${dispatchUrl}/usage`, {
        method: "POST",
        headers: dispatchAuthHeaders(token),
        body: JSON.stringify(body),
      });
    } catch { /* usage is fire-and-forget and never fails the turn */ }
    return next(e);
  });
}
