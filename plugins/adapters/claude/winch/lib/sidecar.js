// sidecar.js — the one lockfile-guarded receiver per store. Owns the loopback
// /wake listener, dispatch registration and recovery, the headless wake
// runner, settle-on-exit, orphan reaping and the stale-waiter sweep.

import { execFile } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePluginConfig } from "./config.js";
import {
  createWakeHandler,
  recoverOnce,
  registerExecutor,
  DEFAULT_DISPATCH_URL,
} from "./dispatch.js";
import {
  acquireLock,
  lockPathFor,
  processCommand,
  pidAlive,
  resolveStateDir,
  writeLockAtomic,
} from "./lock.js";
import { createWakeRunner } from "./runner.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

export async function startSidecar({
  stateDir = resolveStateDir(),
  config = null,
  env = process.env,
  options = {},
  host = "127.0.0.1",
  logger = console,
  fetchImpl = fetch,
  spawnImpl = undefined,
  commandOf = processCommand,
  alive = pidAlive,
  reconcileMs = Number(env.WINCH_DISPATCH_RECONCILE_MS ?? 30000),
  sweepIntervalMs = Number(env.WINCH_CLAUDE_SWEEP_MS ?? 30000),
  wakeSweepIntervalMs = Number(env.WINCH_CLAUDE_WAKE_SWEEP_MS ?? 60000),
  runSweep = null,
  claudeBin = env.WINCH_CLAUDE_BIN || "claude",
  winchBin = env.WINCH_BIN || "winch",
  now = () => Date.now(),
} = {}) {
  const cfg = config ?? resolvePluginConfig({ options, env, hostname: os.hostname() });
  const bearer = String(env.WINCH_WEBHOOK_BEARER ?? "").trim();
  const token = String(env.WINCH_DISPATCH_TOKEN ?? "").trim() || null;
  if (!cfg.dispatchEnabled) throw new Error("winch: dispatch disabled");
  if (!cfg.executorId || !bearer) {
    throw new Error("winch: dispatch needs WINCH_EXECUTOR_ID and WINCH_WEBHOOK_BEARER");
  }
  const consumerId = cfg.consumerId || `${cfg.harness}:${os.hostname()}`;
  const dispatchUrl = cfg.dispatchUrl || DEFAULT_DISPATCH_URL;
  const lockPath = lockPathFor(stateDir);
  const startedAt = now();
  const baseInfo = {
    status: "starting",
    harness: cfg.harness,
    consumerId,
    executorId: cfg.executorId,
    dispatchUrl,
    startedAt,
  };
  const lock = acquireLock(lockPath, baseInfo, { commandOf, alive });
  if (!lock.acquired) {
    return { acquired: false, existing: lock.existing ?? null, lockPath };
  }

  let server = null;
  let port = null;
  let url = null;
  let closed = false;
  let reconcileTimer = null;
  let sweepTimer = null;
  let wakeSweepTimer = null;
  const started = new Map();

  const runner = createWakeRunner({
    harness: cfg.harness,
    consumerId,
    executorId: cfg.executorId,
    dispatchUrl,
    token,
    claudeBin,
    winchBin,
    stateDir,
    logger,
    spawnImpl,
    fetchImpl,
    commandOf,
    alive,
    baseEnv: env,
  });
  runner.reapOrphans();

  const wakeHandler = createWakeHandler({
    bearer,
    wake: (frame) => runner.wake(frame),
    started,
    logger,
    baseUrl: dispatchUrl,
    token,
    fetchImpl,
  });

  server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (requestUrl.pathname !== "/wake") {
      json(res, 404, { error: "not found" });
      return;
    }
    await wakeHandler(req, res);
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(cfg.sidecarPort ?? 0, host, () => {
        port = server.address().port;
        url = `http://${host}:${port}/wake`;
        resolve();
      });
    });
  } catch (err) {
    try { server.close(); } catch { /* not listening */ }
    lock.release();
    throw err;
  }

  writeLockAtomic(lockPath, {
    ...baseInfo,
    status: "ready",
    pid: process.pid,
    port,
    url,
    readyAt: now(),
  });

  let fresh = true;
  const runOnce = async () => {
    if (closed) return null;
    try {
      await registerExecutor({
        baseUrl: dispatchUrl,
        harness: cfg.harness,
        consumerId,
        executorId: cfg.executorId,
        url,
        bearer,
        token,
        fresh,
        fetchImpl,
        logger,
      });
      fresh = false;
    } catch (err) {
      logger?.warn?.(`winch: dispatch register failed: ${err?.message ?? err}`);
      return null;
    }
    try {
      return await recoverOnce({
        baseUrl: dispatchUrl,
        harness: cfg.harness,
        consumerId,
        executorId: cfg.executorId,
        token,
        wake: (frame) => runner.wake(frame),
        started,
        logger,
        fetchImpl,
      });
    } catch (err) {
      logger?.warn?.(`winch: dispatch recover failed: ${err?.message ?? err}`);
      return null;
    }
  };

  const defaultSweep = () => new Promise((resolve) => {
    execFile(winchBin, ["hitl", "sweep"], { env, timeout: 5000 }, (err) => {
      if (err) {
        logger?.warn?.(`winch: hitl sweep failed: ${err?.message ?? err}`);
        resolve(false);
        return;
      }
      resolve(true);
    });
  });
  const sweep = runSweep ?? defaultSweep;
  const sweepNow = async () => {
    if (closed) return false;
    try { return await sweep(); }
    catch (err) {
      logger?.warn?.(`winch: hitl sweep failed: ${err?.message ?? err}`);
      return false;
    }
  };

  const registered = runOnce();
  void sweepNow();
  if (Number(reconcileMs) > 0) {
    reconcileTimer = setInterval(() => { void runOnce(); }, Number(reconcileMs));
    reconcileTimer.unref?.();
  }
  if (Number(sweepIntervalMs) > 0) {
    sweepTimer = setInterval(() => { void sweepNow(); }, Number(sweepIntervalMs));
    sweepTimer.unref?.();
  }
  if (Number(wakeSweepIntervalMs) > 0) {
    wakeSweepTimer = setInterval(() => { if (!closed) runner.reapOrphans(); }, Number(wakeSweepIntervalMs));
    wakeSweepTimer.unref?.();
  }

  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    if (reconcileTimer) clearInterval(reconcileTimer);
    if (sweepTimer) clearInterval(sweepTimer);
    if (wakeSweepTimer) clearInterval(wakeSweepTimer);
    return new Promise((resolve) => {
      server.close(() => {
        lock.release();
        resolve();
      });
    });
  };

  return {
    acquired: true,
    port,
    url,
    lockPath,
    config: { ...cfg, consumerId, dispatchUrl },
    registered,
    runner,
    runOnce,
    sweepNow,
    started,
    close,
    get closed() { return closed; },
  };
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH);

if (invokedDirectly) {
  const logger = {
    info: (...args) => process.stderr.write(`${args.join(" ")}\n`),
    warn: (...args) => process.stderr.write(`${args.join(" ")}\n`),
  };
  try {
    const sidecar = await startSidecar({ logger });
    if (!sidecar.acquired) process.exit(0);
    const shutdown = async () => {
      try { await sidecar.close(); } catch { /* ignore */ }
      process.exit(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  } catch (err) {
    process.stderr.write(`winch claude sidecar: ${err?.message ?? err}\n`);
    process.exit(1);
  }
}
