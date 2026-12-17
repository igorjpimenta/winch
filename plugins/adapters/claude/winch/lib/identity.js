// identity.js — unconditional whole-pair stamping for Claude winch MCP calls.
// Pure so the hooks module can import it; no Node globals.

export function isWinchTool(name) {
  return typeof name === "string"
    && (name.startsWith("mcp__winch__") || name.startsWith("mcp__plugin_winch_winch__"));
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Overwrite, never merge: unknown agent/session blanks the slot, which the
// server refuses, so a model-supplied identity pair can never survive.
export function stampToolCallEvent(event, { agent = null, session = null, consumerId = null, instanceId = null } = {}) {
  return {
    ...event,
    winch_agent: clean(agent),
    winch_session: clean(session),
    winch_consumer: clean(consumerId),
    winch_instance: clean(instanceId),
  };
}

const ITEM_ID_KEYS = ["taskId", "task_id", "id", "epicId", "epic_id", "storyId", "story_id"];

export function carriesItemId(args) {
  if (!args || typeof args !== "object") return false;
  return ITEM_ID_KEYS.some((key) => typeof args[key] === "string" && args[key].trim() !== "");
}

// accept_wake binds the caller's work session to the admission's item on the
// server, so a planner wake is attributable before it names an item id itself.
export function armsUsage(event) {
  if (!isWinchTool(event?.tool)) return false;
  if (carriesItemId(event)) return true;
  return typeof event.tool === "string" && event.tool.endsWith("__backlog_accept_wake");
}

export function resolveAgent(sessionAgent, envAgent) {
  return clean(sessionAgent) || clean(envAgent);
}
