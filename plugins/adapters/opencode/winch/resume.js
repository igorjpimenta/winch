// resume.js — OpenCode wake resume helpers: resume the native session by id,
// fall back fresh only on an explicit invalid-session signal, and rebind the
// replacement session id to the same winch session through /dispatch/rebind.

const INVALID_SESSION_PATTERNS = [
  /No conversation found with session ID:/i,
  /Failed to resume the conversation/i,
  /Failed to resume session/i,
];

export function isInvalidSessionSignal(...texts) {
  return texts.some((text) => typeof text === "string"
    && INVALID_SESSION_PATTERNS.some((pattern) => pattern.test(text)));
}

export function buildWakeArgs({ agent, message, sessionId = null }) {
  const args = ["run", "--agent", agent];
  if (sessionId) args.push("--session", sessionId);
  args.push(message);
  return args;
}

export function buildWakeEnv({ frame = {}, baseEnv = process.env, harness = null } = {}) {
  const env = { ...baseEnv, WINCH_DISPATCH_ENABLED: "0" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("WINCH_WAKE_") || key === "WINCH_AGENT") delete env[key];
  }
  if (harness) env.WINCH_HARNESS = harness;
  if (frame.agent) env.WINCH_AGENT = frame.agent;
  if (frame.sessionId) env.WINCH_WAKE_SESSION_ID = frame.sessionId;
  if (frame.externalSessionId) env.WINCH_WAKE_OLD_EXTERNAL_ID = frame.externalSessionId;
  if (frame.itemId) env.WINCH_WAKE_ITEM_ID = frame.itemId;
  if (frame.admissionId) env.WINCH_WAKE_ADMISSION_ID = frame.admissionId;
  if (frame.attemptNo != null) env.WINCH_WAKE_ATTEMPT_NO = String(frame.attemptNo);
  return env;
}

export async function rebindWakeAlias({
  sessionID,
  agent,
  harness = "opencode",
  env = process.env,
  logger = console,
  fetchImpl = fetch,
  seen = null,
  timeoutMs = 3000,
} = {}) {
  const sessionId = String(env.WINCH_WAKE_SESSION_ID ?? "").trim();
  const externalSessionId = String(sessionID ?? "").trim();
  const agentId = String(agent ?? env.WINCH_AGENT ?? "").trim();
  if (!sessionId || !externalSessionId || !agentId || !harness) return null;
  const key = `${sessionId}\0${externalSessionId}`;
  if (seen) {
    if (seen.has(key)) return null;
    seen.add(key);
  }
  const oldExternalSessionId = String(env.WINCH_WAKE_OLD_EXTERNAL_ID ?? "").trim() || null;
  const baseUrl = String(env.WINCH_DISPATCH_URL || "http://127.0.0.1:38293").replace(/\/+$/, "");
  const token = String(env.WINCH_DISPATCH_TOKEN ?? "").trim();
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const body = { sessionId, harness, agentId, externalSessionId };
  if (oldExternalSessionId) body.oldExternalSessionId = oldExternalSessionId;
  try {
    const res = await fetchImpl(`${baseUrl}/dispatch/rebind`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res?.ok) {
      logger?.warn?.(`winch: alias rebind ${res?.status ?? "failed"}`);
      if (seen) seen.delete(key);
      return null;
    }
    return body;
  } catch (err) {
    logger?.warn?.(`winch: alias rebind failed: ${err?.message ?? err}`);
    if (seen) seen.delete(key);
    return null;
  }
}
