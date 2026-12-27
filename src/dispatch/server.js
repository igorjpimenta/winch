// server.js — HTTP dispatch endpoints and the admission queue pump.
// Executors register here and winch POSTs webhook wakes from here; webhook
// delivery is the main event driver.

import fs from "node:fs";
import path from "node:path";
import { cleanupClosedLayers } from "../capabilities/index.js";
import { HISTORY_LIMIT } from "./envelope.js";
import { makeServerContext, replayEvents } from "./server-support.js";
import { serveHttp } from "./server-routes.js";
import { liveAttemptRow, sessionRowByKey } from "../store/attempts.js";

export const DEFAULT_DISPATCH_PORT = 38293;

// Two pumps over one store double every hand-off: each marks the attempt
// running and posts its own wake, and a start wake and a resume wake carry
// different dedupe keys on the receiver, so both spawn a child. The lock makes
// a second pump a startup error instead of a silent duplicate.
function claimServeLock(store, lockPath) {
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
  try {
    fs.writeFileSync(lockPath, payload, { flag: "wx" });
    return { path: lockPath, release: () => { try { fs.unlinkSync(lockPath); } catch {} } };
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
  }
  let held = null;
  try { held = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch {}
  const pid = Number(held?.pid);
  if (Number.isInteger(pid) && pid > 0) {
    let alive = true;
    try { process.kill(pid, 0); } catch (err) { alive = err?.code === "EPERM"; }
    if (alive) throw new Error(`winch: another dispatch pump is serving this store (pid ${pid}); stop it first`);
  }
  fs.writeFileSync(lockPath, payload);
  return { path: lockPath, release: () => { try { fs.unlinkSync(lockPath); } catch {} } };
}

export function startDispatchServer({ store, port = null, host = "127.0.0.1", intervalMs = null, logger, lockPath = null } = {}) {
  const cfg = store.config ?? {};
  const listenPort = port ?? cfg.dispatchPort ?? DEFAULT_DISPATCH_PORT;
  const pollMs = intervalMs ?? cfg.dispatchIntervalMs ?? 1000;
  const sweepMs = cfg.dispatchSweepMs ?? 30000;
  const consumerTtlMs = cfg.dispatchConsumerTtlMs ?? 90000;
  const histLimit = cfg.eventHistoryLimit ?? HISTORY_LIMIT;
  const authToken = String(process.env.WINCH_DISPATCH_TOKEN ?? "").trim() || null;
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (!loopback && !authToken) throw new Error("winch: dispatch server refuses a non-loopback host without WINCH_DISPATCH_TOKEN");
  const state = { closing: false, pumping: false };
  const serveLock = claimServeLock(store, lockPath ?? path.join(path.dirname(store.dbPath ?? "."), "serve.lock"));
  const pruneConsumers = () => {
    try { store.webhook.prune({ topic: "dispatch", before: Date.now() - consumerTtlMs }); } catch {}
  };
  const sweeper = sweepMs > 0
    ? setInterval(() => {
        try { store.task.sweepExpired({}); } catch {}
        try { cleanupClosedLayers(store); } catch (err) { logger?.warn?.(`winch: layer cleanup failed: ${err?.message ?? err}`); }
        pruneConsumers();
      }, sweepMs)
    : null;
  sweeper?.unref?.();
  store.admission.resetOffers();
  pruneConsumers();
  replayEvents(store, cfg, histLimit);
  const ctx = makeServerContext({ store, cfg, logger, authToken, consumerTtlMs, state, pruneConsumers });
  return serveHttp(ctx, { host, listenPort, pollMs, sweeper, serveLock });
}

export function findSessionByKey(store, sessionKey) {
  return sessionRowByKey(store.db, sessionKey);
}

export function findLiveAttempt(store, itemId) {
  return liveAttemptRow(store.db, itemId);
}
