import { isWinchTool, stampWinchIdentity } from "./identity.js";
import { armsUsage, isFinalAssistant, remember, reportAssistantUsage } from "./usage.js";

// The agent is not on the tool call, only the session: remember it from the
// chat events that carry both, then stamp the pair on every winch call.
export function createWinchHooks({ consumerId = null, instanceId = null, harness = "opencode", logger = console, rebind = null } = {}) {
  const agents = new Map();
  const reported = new Set();
  // Usage is reported only for sessions that have made a winch call binding
  // them to an item (an item id or a successful backlog_accept_wake).
  const engaged = new Set();

  return {
    "chat.message": async (input) => {
      if (input?.sessionID && input?.agent) agents.set(input.sessionID, input.agent);
      if (rebind && input?.sessionID) {
        const pending = rebind({ sessionID: input.sessionID, agent: input.agent ?? process.env.WINCH_AGENT ?? null });
        if (pending) await pending;
      }
    },
    "chat.params": async (input) => {
      if (input?.sessionID && input?.agent) agents.set(input.sessionID, input.agent);
      if (rebind && input?.sessionID) {
        const pending = rebind({ sessionID: input.sessionID, agent: input.agent ?? process.env.WINCH_AGENT ?? null });
        if (pending) await pending;
      }
    },
    "tool.execute.before": async (input, output) => {
      const toolName = input?.tool;
      try {
        const agent = agents.get(input?.sessionID) ?? process.env.WINCH_AGENT ?? null;
        if (rebind && input?.sessionID) {
          const pending = rebind({ sessionID: input.sessionID, agent });
          if (pending) await pending;
        }
        // Unconditional: when the agent is unknown the slot is blanked, so a
        // model-supplied pair can never ride through as identity. Blank means
        // unstamped, and the server refuses that rather than trusting it.
        const stamped = stampWinchIdentity(input, output, { agent, consumerId, instanceId });
        if (stamped && armsUsage(input?.tool, output.args)) remember(engaged, input?.sessionID);
      } catch (err) {
        logger?.warn?.(`winch: identity guard failed: ${err?.message ?? err}`);
        if (isWinchTool(toolName)) throw new Error("winch: identity guard failed; winch tool call refused");
      }
    },
    // A final assistant message carries the turn's cost and token snapshot.
    event: async ({ event } = {}) => {
      if (event?.type !== "message.updated") return;
      const info = event.properties?.info;
      if (!engaged.has(info?.sessionID) || !isFinalAssistant(info) || !remember(reported, info.id)) return;
      const agent = agents.get(info?.sessionID) ?? info?.agent ?? process.env.WINCH_AGENT ?? null;
      reportAssistantUsage({ info, harness, agent, logger });
    },
  };
}
