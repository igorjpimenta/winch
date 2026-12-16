// server.js — dispatch HTTP server lifecycle and admission queue pump.
// Route concerns live under ./routes/.

import http from "node:http";
import path from "node:path";
import { observe, tick as dispatchTick } from "./core.js";
import { deliverDue, deliverWake } from "./delivery.js";
import { cleanupClosedLayers } from "../capabilities/index.js";
import { eventsSince, lastEventId, toEventMessage, HISTORY_LIMIT } from "./envelope.js";
import { sendJson, createUnauthorized } from "./http.js";
import { claimServeLock } from "./serve-lock.js";
import { createDispatchRoutes } from "./routes/dispatch.js";
import { createHitlRoutes } from "./routes/hitl.js";
import { createUsageRoutes } from "./routes/usage.js";
import { createCapabilityRoutes } from "./routes/capabilities.js";

export const DEFAULT_DISPATCH_PORT = 38293;

export function startDispatchServer({ store, port = null, host = "127.0.0.1", intervalMs = null, logger, lockPath = null } = {}) {
  const cfg = store.config ?? {};
  const listenPort = port ?? cfg.dispatchPort ?? DEFAULT_DISPATCH_PORT;
  const pollMs = intervalMs ?? cfg.dispatchIntervalMs ?? 1000;
  const sweepMs = cfg.dispatchSweepMs ?? 30000;
  const consumerTtlMs = cfg.dispatchConsumerTtlMs ?? 90000;
  const histLimit = cfg.eventHistoryLimit ?? HISTORY_LIMIT;
  const authToken = String(process.env.WINCH_DISPATCH_TOKEN ?? "").trim() || null;
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (!loopback && !authToken) {
    throw new Error("winch: dispatch server refuses a non-loopback host without WINCH_DISPATCH_TOKEN");
  }
  let closing = false;
  let pumping = false;
  const lockFile = lockPath ?? path.join(path.dirname(store.dbPath ?? "."), "serve.lock");
  const serveLock = claimServeLock(store, lockFile);

  const pruneConsumers = () => {
    try { store.webhook.prune({ topic: "dispatch", before: Date.now() - consumerTtlMs }); } catch {}
  };
  const sweeper = sweepMs > 0
    ? setInterval(() => {
        try { store.task.sweepExpired({}); } catch {}
        try { store.hitl.sweepWaiters({ at: Date.now() }); } catch {}
        try { cleanupClosedLayers(store); } catch (err) { logger?.warn?.(`winch: layer cleanup failed: ${err?.message ?? err}`); }
        pruneConsumers();
      }, sweepMs)
    : null;
  sweeper?.unref?.();

  store.admission.resetOffers();
  pruneConsumers();
  // Repair any queue gaps from prior writes. `enqueue` is
  // idempotent per event, so replaying mints no duplicate wake for a row
  // the write hook already admitted.
  let since = 0;
  const cursor = lastEventId(store);
  for (;;) {
    const rows = eventsSince(store, since, histLimit);
    if (!rows.length) break;
    for (const row of rows) observe(store, toEventMessage(store, row), Date.now());
    since = rows[rows.length - 1].id;
    if (since >= cursor) break;
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      pruneConsumers();
      const offered = dispatchTick(store, {
        at: Date.now(),
        reachable: store.webhook.harnesses({ topic: "dispatch" }),
        config: cfg,
      });
      for (const row of offered) await deliverWake(store, row, { config: cfg, logger });
      await deliverDue(store, { config: cfg, logger });
    } catch (err) {
      logger?.warn?.(`winch: dispatch pump failed: ${err?.message ?? err}`);
    } finally {
      pumping = false;
    }
  }

  const unauthorized = createUnauthorized(authToken);
  const routeContext = { store, cfg, consumerTtlMs, unauthorized, pump, logger };
  const hitlRoutes = createHitlRoutes(routeContext);
  const routes = [
    createDispatchRoutes(routeContext),
    hitlRoutes,
    createUsageRoutes(routeContext),
    createCapabilityRoutes(routeContext),
  ];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    for (const route of routes) {
      if (await route.handle(req, res, url)) return;
    }
    sendJson(res, 404, { error: "not found" });
  });

  const timer = setInterval(() => {
    if (closing) return;
    void pump();
  }, pollMs);
  if (typeof timer.unref === "function") timer.unref();

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, host, () => {
      resolve({
        port: server.address().port,
        host,
        close: () =>
          new Promise((res) => {
            closing = true;
            clearInterval(timer);
            if (sweeper) clearInterval(sweeper);
            hitlRoutes.abortAll();
            server.close(() => { serveLock.release(); res(); });
          }),
      });
    });
  });
}
