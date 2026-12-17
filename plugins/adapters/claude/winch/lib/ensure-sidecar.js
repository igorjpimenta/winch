// ensure-sidecar.js — SessionStart entry: make sure one detached, lockfile-
// guarded sidecar runs for this store, then print the resolved config JSON.
// Every path exits 0 so sidecar unavailability never blocks a session.

import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePluginConfig, sidecarEnvOverlay } from "./config.js";
import {
  isLiveLock,
  lockPathFor,
  pidAlive,
  processCommand,
  readLock,
  resolveStateDir,
} from "./lock.js";

const SIDECAR_PATH = fileURLToPath(new URL("./sidecar.js", import.meta.url));

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function entryFields(entry) {
  if (!entry || typeof entry !== "object") return {};
  const out = {};
  if (typeof entry.port === "number") out.port = entry.port;
  if (typeof entry.url === "string" && entry.url) out.url = entry.url;
  if (typeof entry.consumerId === "string" && entry.consumerId) out.consumerId = entry.consumerId;
  if (typeof entry.executorId === "string" && entry.executorId) out.executorId = entry.executorId;
  if (typeof entry.dispatchUrl === "string" && entry.dispatchUrl) out.dispatchUrl = entry.dispatchUrl;
  if (typeof entry.harness === "string" && entry.harness) out.harness = entry.harness;
  return out;
}

export async function ensureSidecar({
  options = {},
  env = process.env,
  hostname = os.hostname(),
  stateDir = null,
  spawnImpl = spawn,
  commandOf = processCommand,
  alive = pidAlive,
  readLockImpl = readLock,
  sleep = defaultSleep,
  timeoutMs = 5000,
  intervalMs = 100,
  now = () => Date.now(),
  logger = null,
} = {}) {
  const cfg = resolvePluginConfig({ options, env, hostname });
  const bearer = String(env.WINCH_WEBHOOK_BEARER ?? "").trim();
  const base = {
    harness: cfg.harness,
    consumerId: cfg.consumerId,
    executorId: cfg.executorId,
    dispatchUrl: cfg.dispatchUrl,
    port: null,
    url: null,
    sidecar: "not-started",
    started: false,
    alreadyRunning: false,
  };
  if (!cfg.dispatchEnabled) return { ...base, sidecar: "disabled" };
  if (!cfg.executorId || !bearer) {
    return { ...base, sidecar: "not-configured" };
  }

  const resolvedStateDir = stateDir ?? resolveStateDir(env);
  const lockPath = lockPathFor(resolvedStateDir);
  const live = (entry) => isLiveLock(entry, { commandOf, alive });

  const existing = readLockImpl(lockPath);
  if (live(existing)) {
    if (existing.status === "ready") {
      return {
        ...base,
        ...entryFields(existing),
        sidecar: "ready",
        alreadyRunning: true,
        started: false,
      };
    }
    const deadline = now() + timeoutMs;
    let current = existing;
    while (now() < deadline) {
      await sleep(intervalMs);
      const next = readLockImpl(lockPath);
      if (next && live(next)) current = next;
      if (current.status === "ready") {
        return {
          ...base,
          ...entryFields(current),
          sidecar: "ready",
          alreadyRunning: true,
          started: false,
        };
      }
    }
    return {
      ...base,
      ...entryFields(current),
      sidecar: "starting",
      alreadyRunning: true,
      started: false,
    };
  }

  const childEnv = {
    ...process.env,
    ...sidecarEnvOverlay(cfg, env),
    WINCH_CLAUDE_STATE_DIR: resolvedStateDir,
  };
  let spawnError = null;
  try {
    const child = spawnImpl(process.execPath, [SIDECAR_PATH], {
      detached: true,
      stdio: "ignore",
      env: childEnv,
    });
    child.on?.("error", (err) => {
      spawnError = err;
      logger?.warn?.(`winch: sidecar spawn failed: ${err?.message ?? err}`);
    });
    child.unref?.();
  } catch (err) {
    spawnError = err;
    logger?.warn?.(`winch: sidecar spawn failed: ${err?.message ?? err}`);
  }
  if (spawnError) {
    return { ...base, sidecar: "failed", started: false, error: String(spawnError?.message ?? spawnError) };
  }

  const deadline = now() + timeoutMs;
  let current = readLockImpl(lockPath);
  if (current && live(current) && current.status === "ready") {
    return { ...base, ...entryFields(current), sidecar: "ready", started: true, alreadyRunning: false };
  }
  while (now() < deadline) {
    await sleep(intervalMs);
    current = readLockImpl(lockPath);
    if (current && live(current) && current.status === "ready") {
      return { ...base, ...entryFields(current), sidecar: "ready", started: true, alreadyRunning: false };
    }
  }
  return {
    ...base,
    ...entryFields(current),
    sidecar: "starting",
    started: true,
    alreadyRunning: false,
    error: "sidecar did not become ready before timeout",
  };
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const logger = { warn: (...args) => process.stderr.write(`${args.join(" ")}\n`) };
  let result;
  try {
    result = await ensureSidecar({ logger });
  } catch (err) {
    const cfg = resolvePluginConfig({ env: process.env, hostname: os.hostname() });
    result = {
      harness: cfg.harness,
      consumerId: cfg.consumerId,
      executorId: cfg.executorId,
      dispatchUrl: cfg.dispatchUrl,
      port: null,
      url: null,
      sidecar: "failed",
      started: false,
      alreadyRunning: false,
      error: String(err?.message ?? err),
    };
  }
  process.stdout.write(JSON.stringify(result));
  process.exit(0);
}
