// meta.js — pure before_tool_call identity stamping. No plugin-SDK import,
// so it loads under `node --test` outside the openclaw gateway.

// openclaw exposes MCP tools as mcp__<server>__<tool> (e.g.
// mcp__winch__backlog_claim). Match the exact winch tool prefixes so a model
// tool whose name merely contains "winch" is never stamped or gated.
const WINCH_TOOL = /^(?:mcp__winch__|winch__|winch_)[A-Za-z0-9][A-Za-z0-9_]*$/;
const PLUGIN_WINCH_TOOL = /^mcp__plugin_winch_winch__[A-Za-z0-9][A-Za-z0-9_]*$/;

export function isWinchTool(name) {
  return typeof name === "string" && (WINCH_TOOL.test(name) || PLUGIN_WINCH_TOOL.test(name));
}

// Session resolution mirrors the HookContext the host guarantees for bundled
// MCP tool calls since v2026.5.16-beta.7 (oldest compatible stable:
// v2026.5.18, declared in package.json as openclaw.install.minHostVersion).
// Order below is most stable first: the live session key, then the session
// id, then the single-run id, then the same fields off the event. A null dimension stays
// null in the stamp: src/identity/index.js treats it as a miss and refuses the
// call, so a half-stamped call fails loudly instead of minting a default
// key. With no resolvable dimension at all the hook returns undefined and
// the call proceeds unstamped, for the server to refuse.
export function buildWinchMeta(event, ctx, harness = "openclaw", consumerId = null, instanceId = null) {
  const toolName = event?.toolName ?? ctx?.toolName;
  if (!isWinchTool(toolName)) return undefined;
  const agent = ctx?.agentId ?? event?.agentId ?? null;
  const session = ctx?.sessionKey ?? ctx?.sessionId ?? ctx?.runId ?? event?.sessionId ?? event?.runId ?? null;
  if (agent === null && session === null) return undefined;
  const params = event?.params ?? {};
  return {
    params: {
      ...params,
      _meta: {
        ...(params._meta ?? {}),
        winch: { harness, agent, session, ...(consumerId ? { consumer: consumerId } : {}), ...(instanceId ? { instance: instanceId } : {}) },
      },
    },
  };
}
