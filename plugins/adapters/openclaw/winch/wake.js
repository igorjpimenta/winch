import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

// scheduleSessionTurn only commits for bundled plugins; an npm adapter wakes
// by starting a one-shot agent session through the CLI. The gateway's own
// argv[1] is the internal dist entry, which has no `agent` subcommand, so
// resolve the package's CLI shim beside it.
//
// An agent turn ignores the spawned process's cwd: the run cwd is the session
// entry's spawnedCwd, then the agent's configured cwd/workspace. The gateway's
// `agent` RPC takes a cwd but the CLI never sends it, so the session is created
// with the workspace before the turn starts on that same key.

const GATEWAY_ENV_KEYS = [
  "OPENCLAW_LAUNCHD_LABEL",
  "OPENCLAW_SERVICE_KIND",
  "OPENCLAW_SERVICE_MARKER",
  "OPENCLAW_SERVICE_MANAGED_ENV_KEYS",
  "OPENCLAW_SYSTEMD_UNIT",
  "OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER",
  "OPENCLAW_WINDOWS_TASK_NAME",
];

const INVALID_SESSION_PATTERNS = [
  /No conversation found with session ID:/i,
  /Failed to resume the conversation/i,
  /Failed to resume session/i,
  /session not found/i,
  /no session found/i,
  /unknown session/i,
  /invalid session/i,
  /session .* does not exist/i,
];

export function isInvalidSessionSignal(...texts) {
  return texts.some((text) => typeof text === "string"
    && INVALID_SESSION_PATTERNS.some((pattern) => pattern.test(text)));
}

export function defaultWakeSessionKey({ agent, sessionKey, itemId, message }) {
  return `agent:${agent}:winch:${sessionKey ?? itemId ?? message}`;
}

export function freshWakeSessionKey({ agent, sessionKey, itemId, message, nonce }) {
  const base = defaultWakeSessionKey({ agent, sessionKey, itemId, message });
  return `${base}:fresh:${nonce}`;
}

export function buildWakeArgs({ entry, agent, message, sessionKey }) {
  return [
    entry,
    "agent",
    "--agent", agent,
    "--session-key", sessionKey,
    "--message", message,
  ];
}

export async function rebindWakeAlias({
  baseUrl = process.env.WINCH_DISPATCH_URL || "http://127.0.0.1:38293",
  token = process.env.WINCH_DISPATCH_TOKEN || null,
  sessionId,
  harness,
  agentId,
  externalSessionId,
  oldExternalSessionId = null,
  logger = null,
  fetchImpl = fetch,
  timeoutMs = 3000,
} = {}) {
  if (!sessionId || !harness || !agentId || !externalSessionId) return false;
  const headers = { "content-type": "application/json" };
  const bearer = String(token ?? "").trim();
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const body = { sessionId, harness, agentId, externalSessionId };
  if (oldExternalSessionId) body.oldExternalSessionId = oldExternalSessionId;
  try {
    const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/dispatch/rebind`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res?.ok) {
      logger?.warn?.(`winch: alias rebind ${res?.status ?? "failed"}`);
      return false;
    }
    return true;
  } catch (err) {
    logger?.warn?.(`winch: alias rebind failed: ${err?.message ?? err}`);
    return false;
  }
}

export async function placeWakeSession({ agent, key, cwd }) {
  const { callGatewayFromCli } = await import("openclaw/plugin-sdk/gateway-runtime");
  await callGatewayFromCli("sessions.create", {}, { key, agentId: agent, cwd });
}

async function runWake({
  entry,
  harness,
  logger,
  spawnImpl,
  fetchImpl,
  baseUrl,
  token,
  maxAttempts,
  retryDelayMs,
  sleep,
  nonce,
  frame,
  placeSession,
  placeCwd,
}) {
  const resumeKey = frame.kind === "resume" && frame.externalSessionId
    ? frame.externalSessionId
    : null;
  let key = resumeKey ?? defaultWakeSessionKey(frame);
  let fellBack = false;
  let last = null;
  let skipDelay = false;
  const placed = new Set();

  const spawnOnce = () =>
    new Promise((resolve, reject) => {
      if (placeCwd && frame.cwd && !placed.has(key)) {
        placed.add(key);
        Promise.resolve()
          .then(() => placeSession({ agent: frame.agent, key, cwd: frame.cwd }))
          .catch((error) => logger?.warn?.(`winch: wake session not placed in ${frame.cwd}: ${error?.message ?? error}`))
          .finally(() => runChild());
        return;
      }
      runChild();

      function runChild() {
        const args = buildWakeArgs({ entry, agent: frame.agent, message: frame.message, sessionKey: key });
        const env = { ...process.env };
        for (const envKey of GATEWAY_ENV_KEYS) delete env[envKey];
        if (frame.agent) env.WINCH_AGENT = frame.agent;
        if (frame.sessionId) env.WINCH_WAKE_SESSION_ID = frame.sessionId;
        if (frame.externalSessionId) env.WINCH_WAKE_OLD_EXTERNAL_ID = frame.externalSessionId;
        if (frame.itemId) env.WINCH_WAKE_ITEM_ID = frame.itemId;
        if (frame.admissionId) env.WINCH_WAKE_ADMISSION_ID = frame.admissionId;
        if (frame.attemptNo != null) env.WINCH_WAKE_ATTEMPT_NO = String(frame.attemptNo);
        const child = spawnImpl(process.execPath, args, {
          detached: true,
          stdio: ["ignore", "ignore", "pipe"],
          ...(placeCwd && frame.cwd ? { cwd: frame.cwd } : {}),
          env,
        });
        let stderr = "";
        child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
        child.on("error", reject);
        child.on("exit", (code) => resolve({ code: code ?? 1, stderr }));
        child.unref();
      }
    });

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0 && !skipDelay) await sleep(retryDelayMs);
    skipDelay = false;
    let outcome;
    try {
      outcome = await spawnOnce();
    } catch (err) {
      last = err;
      continue;
    }
    if (outcome.code === 0) return { code: 0, sessionKey: key, fellBack };
    const detail = outcome.stderr ? `: ${outcome.stderr.trim().split("\n").slice(-2).join(" | ")}` : "";
    const error = new Error(`exit ${outcome.code}${detail}`);
    if (resumeKey && !fellBack && isInvalidSessionSignal(outcome.stderr)) {
      fellBack = true;
      const oldKey = key;
      key = freshWakeSessionKey({ ...frame, nonce: nonce() });
      logger?.warn?.(`winch: resume ${frame.itemId ?? frame.sessionKey ?? ""} cannot load ${oldKey}; starting a fresh session`);
      if (frame.sessionId) {
        await rebindWakeAlias({
          baseUrl,
          token,
          sessionId: frame.sessionId,
          harness,
          agentId: frame.agent,
          externalSessionId: key,
          oldExternalSessionId: frame.externalSessionId,
          logger,
          fetchImpl,
        });
      }
      skipDelay = true;
      last = error;
      continue;
    }
    last = error;
  }
  throw last ?? new Error("winch: wake failed");
}

function resolveEntry(cfg) {
  const candidates = [
    cfg.dispatchOpenclawBin,
    path.resolve(path.dirname(process.argv[1] ?? ""), "..", "openclaw.mjs"),
    "/opt/homebrew/bin/openclaw",
  ].filter(Boolean);
  return candidates.find((c) => { try { return existsSync(c); } catch { return false; } }) ?? candidates[0];
}

export function buildWake({
  cfg,
  logger,
  harness = "openclaw",
  placeSession = placeWakeSession,
  spawnImpl = spawn,
  fetchImpl = fetch,
  baseUrl = process.env.WINCH_DISPATCH_URL || "http://127.0.0.1:38293",
  token = process.env.WINCH_DISPATCH_TOKEN || null,
  maxAttempts = 3,
  retryDelayMs = 5000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nonce = () => `${Date.now().toString(36)}-${process.pid}`,
} = {}) {
  const entry = resolveEntry(cfg ?? {});
  return (frame) => runWake({
    entry, harness, logger, spawnImpl, fetchImpl, baseUrl, token,
    maxAttempts, retryDelayMs, sleep, nonce, frame,
    placeSession, placeCwd: true,
  });
}

export function createOpenClawWake({
  entry,
  harness = "openclaw",
  logger = console,
  spawnImpl = spawn,
  fetchImpl = fetch,
  baseUrl = process.env.WINCH_DISPATCH_URL || "http://127.0.0.1:38293",
  token = process.env.WINCH_DISPATCH_TOKEN || null,
  maxAttempts = 3,
  retryDelayMs = 5000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nonce = () => `${Date.now().toString(36)}-${process.pid}`,
} = {}) {
  return (frame) => runWake({
    entry, harness, logger, spawnImpl, fetchImpl, baseUrl, token,
    maxAttempts, retryDelayMs, sleep, nonce, frame,
    placeSession: null, placeCwd: false,
  });
}
