import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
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

export function defaultWakeStateDir(env = process.env) {
  const override = String(env.WINCH_OPENCLAW_WAKE_STATE_DIR ?? "").trim();
  return override || path.join(homedir(), ".openclaw", "state", "winch-wakes");
}

function wakeRecordPath(stateDir, ownerPid, childPid) {
  return path.join(stateDir, `wake-${ownerPid}-${childPid}.json`);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === "EPERM"; }
}

function processCommand(pid) {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function reapPid(pid) {
  try { process.kill(-pid, "SIGKILL"); }
  catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

export function reapOrphans({
  stateDir = defaultWakeStateDir(),
  logger = null,
  alive = pidAlive,
  commandOf = processCommand,
  kill = reapPid,
} = {}) {
  let names = [];
  try { names = readdirSync(stateDir); } catch { return 0; }
  let killed = 0;
  for (const name of names) {
    if (!name.startsWith("wake-") || !name.endsWith(".json")) continue;
    const file = path.join(stateDir, name);
    let entry;
    try { entry = JSON.parse(readFileSync(file, "utf8")); }
    catch { try { unlinkSync(file); } catch {} continue; }
    if (!entry?.pid || !entry?.ownerPid) { try { unlinkSync(file); } catch {} continue; }
    if (alive(entry.ownerPid)) continue; // owner alive: not an orphan
    if (alive(entry.pid)) {
      const cmd = commandOf(entry.pid);
      if (cmd.includes("--session-key") && entry.sessionKey && cmd.includes(entry.sessionKey)) {
        kill(entry.pid);
        killed += 1;
      }
    }
    try { unlinkSync(file); } catch {}
  }
  if (killed) logger?.warn?.(`winch: reaped ${killed} orphaned wake(s)`);
  return killed;
}

async function runWake({
  entry,
  harness,
  logger,
  spawnImpl,
  fetchImpl,
  baseUrl,
  token,
  nonce,
  frame,
  placeSession,
  placeCwd,
  stateDir,
}) {
  const resumeKey = frame.kind === "resume" && frame.externalSessionId
    ? frame.externalSessionId
    : null;
  let key = resumeKey ?? defaultWakeSessionKey(frame);
  let fellBack = false;
  const placed = new Set();

  const spawnKey = (targetKey) =>
    new Promise((resolve, reject) => {
      const runChild = () => {
        const args = buildWakeArgs({ entry, agent: frame.agent, message: frame.message, sessionKey: targetKey });
        const env = { ...process.env };
        for (const envKey of GATEWAY_ENV_KEYS) delete env[envKey];
        for (const envKey of Object.keys(env)) {
          if (envKey.startsWith("WINCH_WAKE_") || envKey === "WINCH_AGENT") delete env[envKey];
        }
        if (harness) env.WINCH_HARNESS = harness;
        if (frame.agent) env.WINCH_AGENT = frame.agent;
        if (frame.sessionId) env.WINCH_WAKE_SESSION_ID = frame.sessionId;
        if (frame.externalSessionId) env.WINCH_WAKE_OLD_EXTERNAL_ID = frame.externalSessionId;
        if (frame.itemId) env.WINCH_WAKE_ITEM_ID = frame.itemId;
        if (frame.admissionId) env.WINCH_WAKE_ADMISSION_ID = frame.admissionId;
        if (frame.attemptNo != null) env.WINCH_WAKE_ATTEMPT_NO = String(frame.attemptNo);
        let child;
        try {
          child = spawnImpl(process.execPath, args, {
            detached: true,
            stdio: ["ignore", "ignore", "pipe"],
            ...(placeCwd && frame.cwd ? { cwd: frame.cwd } : {}),
            env,
          });
        } catch (err) {
          reject(err);
          return;
        }
        const file = child.pid ? wakeRecordPath(stateDir, process.pid, child.pid) : null;
        if (file) {
          try {
            mkdirSync(stateDir, { recursive: true });
            writeFileSync(file, JSON.stringify({
              pid: child.pid,
              ownerPid: process.pid,
              agent: frame.agent ?? null,
              sessionKey: targetKey,
              itemId: frame.itemId ?? null,
              admissionId: frame.admissionId ?? null,
              message: frame.message ?? "",
              startedAt: Date.now(),
            }));
          } catch (err) {
            logger?.warn?.(`winch: wake record not written: ${err?.message ?? err}`);
          }
        }
        const forget = () => { try { if (file) unlinkSync(file); } catch {} };
        let stderr = "";
        child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
        child.on("error", (err) => { forget(); reject(err); });
        child.on("exit", (code) => { forget(); resolve({ code: code ?? 1, stderr }); });
        child.unref();
      };

      if (placeCwd && frame.cwd && !placed.has(targetKey)) {
        placed.add(targetKey);
        Promise.resolve()
          .then(() => placeSession({ agent: frame.agent, key: targetKey, cwd: frame.cwd }))
          .catch((error) => logger?.warn?.(`winch: wake session not placed in ${frame.cwd}: ${error?.message ?? error}`))
          .finally(() => runChild());
        return;
      }
      runChild();
    });

  const exitError = (outcome) => {
    const detail = outcome.stderr ? `: ${outcome.stderr.trim().split("\n").slice(-2).join(" | ")}` : "";
    return new Error(`exit ${outcome.code}${detail}`);
  };

  let outcome = await spawnKey(key);
  if (outcome.code === 0) return { code: 0, sessionKey: key, fellBack };
  if (resumeKey && isInvalidSessionSignal(outcome.stderr)) {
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
    outcome = await spawnKey(key);
    if (outcome.code === 0) return { code: 0, sessionKey: key, fellBack };
  }
  throw exitError(outcome);
}

function resolveEntry(cfg, env = process.env) {
  const candidates = [
    cfg.dispatchOpenclawBin,
    env.WINCH_OPENCLAW_BIN,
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
  nonce = () => `${Date.now().toString(36)}-${process.pid}`,
  stateDir = defaultWakeStateDir(),
} = {}) {
  const entry = resolveEntry(cfg ?? {});
  return (frame) => runWake({
    entry, harness, logger, spawnImpl, fetchImpl, baseUrl, token,
    nonce, frame, placeSession, placeCwd: true, stateDir,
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
  nonce = () => `${Date.now().toString(36)}-${process.pid}`,
  stateDir = defaultWakeStateDir(),
} = {}) {
  return (frame) => runWake({
    entry, harness, logger, spawnImpl, fetchImpl, baseUrl, token,
    nonce, frame, placeSession: null, placeCwd: false, stateDir,
  });
}
