// runner.js — headless `claude -p` wake children. Resumes the original
// transcript by default, falls back fresh only on an explicit invalid-resume
// signal, reports headless JSON usage, settles the wake on exit, and reaps
// children whose sidecar owner is gone.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { postSettle, postUsage, DEFAULT_DISPATCH_URL } from "./dispatch.js";
import { pidAlive, processCommand, resolveStateDir, wakesDirFor } from "./lock.js";
import { isInvalidResumeSignal, parseHeadlessResult, usageFromHeadlessResult } from "./usage.js";

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const USAGE_STATE_NAME = "claude-wake-usage.json";

function appendCapped(current, chunk) {
  const next = current + chunk.toString("utf8");
  return next.length > MAX_OUTPUT_BYTES ? next.slice(next.length - MAX_OUTPUT_BYTES) : next;
}

export function buildHeadlessArgs({ frame, harness, consumerId = null, executorId = null, winchBin = "winch", resumeId = null }) {
  const mcpEnv = { WINCH_HARNESS: harness };
  if (frame?.agent) mcpEnv.WINCH_AGENT = frame.agent;
  if (consumerId) mcpEnv.WINCH_CONSUMER_ID = consumerId;
  if (executorId) mcpEnv.WINCH_EXECUTOR_ID = executorId;
  const mcpConfig = {
    mcpServers: {
      winch: {
        command: winchBin,
        args: ["serve", "--mcp", "stdio"],
        env: mcpEnv,
      },
    },
  };
  const args = [
    "-p",
    "--output-format", "json",
    "--permission-mode", "auto",
    "--permission-prompts", "host",
    "--permission-prompt-tool", "mcp__winch__permission_prompt",
    "--mcp-config", JSON.stringify(mcpConfig),
  ];
  if (resumeId) args.push("--resume", resumeId);
  args.push(String(frame?.message ?? ""));
  return args;
}

export function buildWakeEnv({
  frame,
  harness,
  consumerId = null,
  executorId = null,
  baseEnv = process.env,
}) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith("WINCH_CLAUDE_WAKE_") || key.startsWith("WINCH_WAKE_") || key === "WINCH_AGENT") {
      delete env[key];
    }
  }
  if (harness) env.WINCH_HARNESS = harness;
  if (frame?.agent) env.WINCH_AGENT = frame.agent;
  if (consumerId) env.WINCH_CONSUMER_ID = consumerId;
  if (executorId) env.WINCH_EXECUTOR_ID = executorId;
  if (consumerId) env.WINCH_CLAUDE_WAKE_CONSUMER_ID = consumerId;
  if (executorId) env.WINCH_CLAUDE_WAKE_EXECUTOR_ID = executorId;
  if (frame?.itemId) env.WINCH_CLAUDE_WAKE_ITEM_ID = frame.itemId;
  if (frame?.admissionId) env.WINCH_CLAUDE_WAKE_ADMISSION_ID = frame.admissionId;
  if (frame?.attemptNo != null) env.WINCH_CLAUDE_WAKE_ATTEMPT_NO = String(frame.attemptNo);
  if (frame?.sessionId) env.WINCH_CLAUDE_WAKE_SESSION_ID = frame.sessionId;
  if (frame?.externalSessionId) env.WINCH_CLAUDE_WAKE_OLD_EXTERNAL_ID = frame.externalSessionId;
  delete env.WINCH_SESSION;
  return env;
}

export function createWakeRunner({
  harness = "claude",
  consumerId = null,
  executorId = null,
  dispatchUrl = DEFAULT_DISPATCH_URL,
  token = null,
  claudeBin = process.env.WINCH_CLAUDE_BIN || "claude",
  winchBin = process.env.WINCH_BIN || "winch",
  stateDir = resolveStateDir(),
  logger = console,
  spawnImpl = spawn,
  fetchImpl = fetch,
  commandOf = processCommand,
  alive = pidAlive,
  baseEnv = process.env,
} = {}) {
  const wakeDir = wakesDirFor(stateDir);
  const usageStatePath = path.join(stateDir, USAGE_STATE_NAME);
  const inflight = new Set();

  const recordPath = (ownerPid, childPid) => path.join(wakeDir, `wake-${ownerPid}-${childPid}.json`);

  function spawnHeadless({ frame, resumeId }) {
    return new Promise((resolve, reject) => {
      const args = buildHeadlessArgs({ frame, harness, consumerId, executorId, winchBin, resumeId });
      const env = buildWakeEnv({ frame, harness, consumerId, executorId, baseEnv });
      let child;
      try {
        child = spawnImpl(claudeBin, args, {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          ...(frame.cwd ? { cwd: frame.cwd } : {}),
          env,
        });
      } catch (err) {
        reject(err);
        return;
      }
      const file = child.pid ? recordPath(process.pid, child.pid) : null;
      if (file) {
        try {
          fs.mkdirSync(wakeDir, { recursive: true });
          fs.writeFileSync(file, JSON.stringify({
            pid: child.pid,
            ownerPid: process.pid,
            agent: frame.agent ?? null,
            itemId: frame.itemId ?? null,
            admissionId: frame.admissionId ?? null,
            message: frame.message ?? "",
            cwd: frame.cwd ?? null,
            command: claudeBin,
            startedAt: Date.now(),
          }));
        } catch (err) {
          logger?.warn?.(`winch: wake record not written: ${err?.message ?? err}`);
        }
      }
      const forget = () => { try { if (file) fs.unlinkSync(file); } catch { /* already gone */ } };
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk) => { stdout = appendCapped(stdout, chunk); });
      child.stderr?.on("data", (chunk) => { stderr = appendCapped(stderr, chunk); });
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        forget();
        fn(value);
      };
      child.on("error", (err) => finish(reject, err));
      child.on("close", (code) => finish(resolve, { code: code ?? 1, stdout, stderr }));
      child.unref?.();
    });
  }

  function loadUsageState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(usageStatePath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveUsageState(state) {
    try {
      const keys = Object.keys(state);
      if (keys.length > 1000) {
        for (const key of keys.slice(0, keys.length - 1000)) delete state[key];
      }
      fs.mkdirSync(path.dirname(usageStatePath), { recursive: true });
      const tmp = `${usageStatePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, usageStatePath);
    } catch (err) {
      logger?.warn?.(`winch: usage state not written: ${err?.message ?? err}`);
    }
  }

  // Resumed headless runs report cumulative cost across the whole session;
  // persist the last seen cumulative total per Claude session and report only
  // the delta so earlier turns are not counted twice.
  function costDeltaFor(result, key) {
    const total = typeof result?.total_cost_usd === "number" && Number.isFinite(result.total_cost_usd)
      ? result.total_cost_usd
      : null;
    if (total === null) return null;
    const state = loadUsageState();
    const prev = typeof state[key] === "number" && Number.isFinite(state[key]) ? state[key] : null;
    const delta = prev === null ? total : Math.max(0, total - prev);
    state[key] = total;
    saveUsageState(state);
    return delta;
  }

  async function reportResult({ result, frame }) {
    if (!result || typeof result !== "object") return null;
    const resultSessionId = typeof result.session_id === "string" && result.session_id.trim()
      ? result.session_id.trim()
      : null;
    const session = frame.kind === "resume"
      ? (frame.externalSessionId ?? resultSessionId)
      : resultSessionId;
    if (!session) return null;
    const costKey = resultSessionId || frame.sessionId || frame.externalSessionId || frame.itemId || session;
    const costUsd = costDeltaFor(result, costKey);
    const body = usageFromHeadlessResult(result, {
      costUsd,
      harness,
      agent: frame.agent,
      session,
    });
    if (!body) return null;
    // The recovered row's current alias always resolves to the winch session,
    // even when a fresh fallback minted a replacement Claude session id.
    if (frame.kind === "resume" && frame.recoveredSessionKey) body.sessionKey = frame.recoveredSessionKey;
    await postUsage({ baseUrl: dispatchUrl, token, body, logger, fetchImpl });
    return body;
  }

  async function settleFrame(frame) {
    await postSettle({
      baseUrl: dispatchUrl,
      admissionId: frame?.admissionId ?? null,
      itemId: frame?.itemId ?? frame?.sessionKey ?? null,
      attemptId: frame?.attemptId ?? null,
      attemptNo: frame?.attemptNo ?? null,
      consumerId,
      token,
      logger,
      fetchImpl,
    });
  }

  const wake = (frame) => {
    const key = frame?.admissionId
      ? `start:${frame.admissionId}:${frame.attemptNo ?? "none"}`
      : (frame?.itemId ? `resume:${frame.itemId}:${frame.attemptId ?? "none"}` : null);
    if (key && inflight.has(key)) return Promise.resolve({ deduped: true });
    if (key) inflight.add(key);
    const run = (async () => {
      try {
        const resumeId = frame.kind === "resume" && frame.externalSessionId
          ? frame.externalSessionId
          : null;
        let outcome = await spawnHeadless({ frame, resumeId });
        let fellBack = false;
        if (resumeId && isInvalidResumeSignal(outcome.stderr, outcome.stdout)) {
          fellBack = true;
          logger?.warn?.(`winch: resume ${frame.itemId} cannot load ${resumeId}; starting a fresh transcript`);
          outcome = await spawnHeadless({ frame, resumeId: null });
        }
        const result = parseHeadlessResult(outcome.stdout);
        if (result) await reportResult({ result, frame });
        if (outcome.code !== 0) {
          throw new Error(`claude exited ${outcome.code}${outcome.stderr ? `: ${outcome.stderr.trim().split("\n").slice(-2).join(" | ")}` : ""}`);
        }
        return { code: outcome.code, fellBack, result };
      } finally {
        await settleFrame(frame);
      }
    })();
    return run.finally(() => { if (key) inflight.delete(key); });
  };

  // A wake child is orphaned only when the sidecar that spawned it is gone;
  // kill its process group only after confirming the PID still runs a wake
  // child for this item, so a recycled PID is never touched.
  function reapOrphans() {
    let names = [];
    try { names = fs.readdirSync(wakeDir); } catch { return 0; }
    let killed = 0;
    for (const name of names) {
      if (!name.startsWith("wake-") || !name.endsWith(".json")) continue;
      const file = path.join(wakeDir, name);
      let entry;
      try { entry = JSON.parse(fs.readFileSync(file, "utf8")); }
      catch { try { fs.unlinkSync(file); } catch { /* ignore */ } continue; }
      if (!entry?.pid || !entry?.ownerPid) {
        try { fs.unlinkSync(file); } catch { /* ignore */ }
        continue;
      }
      if (alive(entry.ownerPid) && commandOf(entry.ownerPid).includes("sidecar.js")) continue;
      if (alive(entry.pid)) {
        const cmd = commandOf(entry.pid);
        if (cmd.includes("--permission-prompt-tool") && entry.itemId && cmd.includes(entry.itemId)) {
          try { process.kill(-entry.pid, "SIGKILL"); }
          catch { try { process.kill(entry.pid, "SIGKILL"); } catch { /* gone */ } }
          killed += 1;
        }
      }
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
    if (killed) logger?.warn?.(`winch: reaped ${killed} orphaned wake(s)`);
    return killed;
  }

  return { wake, reapOrphans, settleFrame, reportResult, inflight };
}
