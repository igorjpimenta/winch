// server.js — HTTP dispatch endpoints and the admission queue pump.
// Executors register here and winch POSTs webhook wakes from here; webhook
// delivery is the main event driver.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { observe, recover, tick as dispatchTick } from "./core.js";
import { deliverDue, deliverWake } from "./delivery.js";
import { ensureWorkspace } from "../capabilities/workspace/index.js";
import { cleanupClosedLayers } from "../capabilities/index.js";
import { StaleRegistrationError } from "../store/webhook.js";
import { eventsSince, lastEventId, toEventMessage, HISTORY_LIMIT } from "./envelope.js";
import { decisionForRequest, denyDecision, waitForHitlDecision } from "../tools/hitl-wait.js";

export const DEFAULT_DISPATCH_PORT = 38293;

const USAGE_NUM = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Canonical usage shape from the harness. Accepts snake_case aliases so a
// plugin need not match our field names exactly. Returns null when nothing
// numeric/identifiable is present, so the endpoint rejects empty payloads.
function normalizeUsage(raw) {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const model = typeof raw.model === "string" && raw.model.trim() !== "" ? raw.model.trim() : null;
  const out = {
    model,
    tokensIn: USAGE_NUM(raw.tokensIn ?? raw.tokens_in ?? raw.inputTokens ?? raw.input_tokens),
    tokensOut: USAGE_NUM(raw.tokensOut ?? raw.tokens_out ?? raw.outputTokens ?? raw.output_tokens),
    cacheRead: USAGE_NUM(raw.cacheRead ?? raw.cache_read ?? raw.cachedTokens ?? raw.cached_tokens),
    costUsd: USAGE_NUM(raw.costUsd ?? raw.cost_usd ?? raw.cost),
    toolCalls: USAGE_NUM(raw.toolCalls ?? raw.tool_calls),
  };
  if (out.model === null && out.tokensIn === null && out.tokensOut === null &&
      out.cacheRead === null && out.costUsd === null && out.toolCalls === null) {
    return null;
  }
  return out;
}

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
  if (!loopback && !authToken) {
    throw new Error("winch: dispatch server refuses a non-loopback host without WINCH_DISPATCH_TOKEN");
  }
  let closing = false;
  let pumping = false;
  const activeHitlWaits = new Set();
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

  function json(res, status, body) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  function unauthorized(req) {
    if (!authToken) return false;
    const auth = req.headers?.authorization ?? "";
    return auth !== `Bearer ${authToken}`;
  }

  async function readJson(req, res) {
    let size = 0;
    let raw = "";
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) {
        json(res, 413, { error: "body too large" });
        return undefined;
      }
      raw += chunk;
    }
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      json(res, 400, { error: "invalid json body" });
      return undefined;
    }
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

  // A directory failure withholds the row and resets its delivery mark, so the
  // pump retries instead of handing out a wake with nothing behind it.
  function prepareRecoverRows(result, { consumerId, at }) {
    const prepared = new Map();
    const prepare = (itemId) => {
      if (!prepared.has(itemId)) {
        try {
          ensureWorkspace(store, itemId);
          prepared.set(itemId, { capabilities: store.item.get(itemId)?.capabilities ?? [] });
        } catch (error) {
          prepared.set(itemId, { error });
        }
      }
      return prepared.get(itemId);
    };
    const reason = (err) => String(err?.message ?? err);
    const start = [];
    for (const row of result.start ?? []) {
      const p = prepare(row.itemId);
      if (p.error) {
        store.delivery.resetForConsumer(row.admissionId, row.attemptNo, row.activeConsumerId ?? consumerId, { at });
        logger?.warn?.(`winch: recover withholding ${row.itemId}: workspace ${reason(p.error)}`);
        continue;
      }
      start.push({ ...row, capabilities: p.capabilities });
    }
    const resume = [];
    for (const row of result.resume ?? []) {
      const itemId = row.task?.id;
      if (!itemId) continue;
      const p = prepare(itemId);
      if (p.error) {
        store.resume.settle({ itemId, attemptKey: row.attemptKey ?? null, consumerId, at });
        logger?.warn?.(`winch: recover withholding resume ${itemId}: workspace ${reason(p.error)}`);
        continue;
      }
      resume.push({ ...row, capabilities: p.capabilities ?? row.capabilities ?? [] });
    }
    return { ...result, start, resume };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/dispatch/register") {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const body = await readJson(req, res);
      if (body === undefined) return;
      try {
        const harness = typeof body.harness === "string" ? body.harness.trim() : "";
        const executorId = typeof body.executorId === "string" ? body.executorId.trim() : "";
        const consumerId = typeof body.consumerId === "string" ? body.consumerId.trim() : "";
        const instanceId = typeof body.instanceId === "string" ? body.instanceId.trim() : "";
        const fresh = body.fresh === true;
        if (!harness || (!consumerId && !executorId)) throw new Error("dispatch registration requires harness and consumerId or executorId");
        const id = consumerId || executorId;
        const row = store.webhook.upsert({
          topic: "dispatch",
          id,
          harness,
          executorId: executorId || null,
          instanceId: instanceId || executorId || id,
          url: body.url,
          bearer: body.bearer,
          timeoutMs: body.timeoutMs ?? null,
          leaseMs: consumerTtlMs,
          managed: true,
          fresh,
        });
        json(res, 201, {
          ok: true, topic: row.topic, id: row.id, harness: row.harness,
          executorId: row.executorId, instanceId: row.instanceId,
          generation: row.generation, leaseUntil: row.leaseUntil,
        });
        void pump();
      } catch (err) {
        if (err instanceof StaleRegistrationError || err?.code === "stale_instance") {
          const current = err.current
            ? { instanceId: err.current.instanceId ?? null, generation: err.current.generation ?? null,
                state: err.current.state ?? null, leaseUntil: err.current.leaseUntil ?? null }
            : null;
          json(res, 409, { error: String(err.message ?? err), code: "stale_instance", current });
        } else {
          json(res, 400, { error: String(err?.message ?? err) });
        }
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/dispatch/notify") {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const body = await readJson(req, res);
      if (body === undefined) return;
      if (body?.type === "settle") {
        const consumerId = typeof body.consumerId === "string" && body.consumerId ? body.consumerId : null;
        const settledAt = Date.now();
        if (typeof body.admissionId === "string" && body.admissionId) {
          store.delivery.settle({
            admissionId: body.admissionId,
            attemptNo: Number.isInteger(body.attemptNo) ? body.attemptNo : null,
            consumerId,
            at: settledAt,
          });
          store.hitl.markWaiterLost({
            admissionId: body.admissionId,
            consumerId,
            at: settledAt,
          });
        } else if (typeof body.itemId === "string" && body.itemId) {
          const attemptKey = typeof body.attemptId === "string" && body.attemptId ? body.attemptId : null;
          store.resume.settle({
            itemId: body.itemId,
            attemptKey,
            consumerId,
            at: settledAt,
          });
          store.hitl.markWaiterLost({
            itemId: body.itemId,
            attemptId: attemptKey,
            consumerId,
            at: settledAt,
          });
        }
      }
      json(res, 202, { ok: true });
      void pump();
      return;
    }
    if (req.method === "POST" && url.pathname === "/dispatch/recover") {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const body = await readJson(req, res);
      if (body === undefined) return;
      try {
        const at = Date.now();
        const consumerId = String(body.consumerId ?? "").trim() || null;
        const result = recover(store, {
          harness: String(body.harness ?? "").trim(),
          consumerId,
          at,
          config: cfg,
          mutate: true,
        });
        json(res, 200, prepareRecoverRows(result, { consumerId, at }));
      } catch (err) {
        json(res, 400, { error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/dispatch/rebind") {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const body = await readJson(req, res);
      if (body === undefined) return;
      try {
        const result = store.session.rebind({
          sessionId: typeof body.sessionId === "string" ? body.sessionId.trim() : "",
          harness: typeof body.harness === "string" ? body.harness.trim() : "",
          agentId: typeof body.agentId === "string" ? body.agentId.trim() : "",
          externalSessionId: typeof body.externalSessionId === "string" ? body.externalSessionId.trim() : "",
          oldExternalSessionId: typeof body.oldExternalSessionId === "string" && body.oldExternalSessionId.trim()
            ? body.oldExternalSessionId.trim()
            : null,
          at: Date.now(),
        });
        json(res, 200, {
          ok: true,
          sessionId: result.sessionId,
          harness: result.harness,
          agentId: result.agentId,
          externalSessionId: result.externalSessionId,
          isCurrent: result.isCurrent,
        });
      } catch (err) {
        json(res, err?.code === "conflict" ? 409 : err?.code === "not_found" ? 404 : 400, { error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/hitl/open") {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const body = await readJson(req, res);
      if (body === undefined) return;
      try {
        const opened = store.hitl.open({
          kind: body.kind,
          harness: typeof body.harness === "string" ? body.harness.trim() : body.harness,
          agentId: typeof body.agentId === "string" ? body.agentId.trim() : body.agentId,
          externalSessionId: typeof body.externalSessionId === "string" ? body.externalSessionId.trim() : body.externalSessionId,
          consumerId: typeof body.consumerId === "string" && body.consumerId.trim() ? body.consumerId.trim() : null,
          itemId: typeof body.itemId === "string" && body.itemId.trim() ? body.itemId.trim() : null,
          attemptId: typeof body.attemptId === "string" && body.attemptId.trim() ? body.attemptId.trim() : null,
          admissionId: typeof body.admissionId === "string" && body.admissionId.trim() ? body.admissionId.trim() : null,
          attemptNo: body.attemptNo ?? null,
          toolUseId: body.toolUseId,
          toolName: body.toolName,
          input: body.input ?? {},
        });
        if (!opened.ok) {
          json(res, 200, {
            ok: true,
            id: null,
            immediate: true,
            decision: denyDecision(opened.message ?? "claim or accept the wake before requesting tools", false),
          });
          return;
        }
        if (opened.immediate || opened.request.consumed_at != null) {
          json(res, 200, {
            ok: true,
            id: opened.request.id,
            immediate: true,
            decision: decisionForRequest(opened.request),
          });
          return;
        }
        json(res, 200, {
          ok: true,
          id: opened.request.id,
          immediate: false,
          existing: opened.existing === true,
          takenOver: opened.takenOver === true,
        });
      } catch (err) {
        json(res, err?.code === "conflict" ? 409 : 400, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/hitl/wait") {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const body = await readJson(req, res);
      if (body === undefined) return;
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) { json(res, 400, { error: "hitl wait requires id" }); return; }
      const controller = new AbortController();
      activeHitlWaits.add(controller);
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      res.on("close", onClose);
      try {
        const decision = await waitForHitlDecision({ store, id, cfg, logger, signal: controller.signal });
        if (controller.signal.aborted) {
          if (!res.writableEnded && !res.destroyed) json(res, 503, { error: "hitl wait aborted" });
          return;
        }
        json(res, 200, { ok: true, decision });
      } catch (err) {
        json(res, 500, { error: String(err?.message ?? err) });
      } finally {
        activeHitlWaits.delete(controller);
        res.off("close", onClose);
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/hitl/cancel") {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const body = await readJson(req, res);
      if (body === undefined) return;
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) { json(res, 400, { error: "hitl cancel requires id" }); return; }
      const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
      const row = store.hitl.cancel({ id, note, decidedBy: "system" });
      json(res, 200, { ok: true, cancelled: Boolean(row), status: row?.status ?? store.hitl.get(id)?.status ?? null });
      return;
    }
    if (req.method === "POST" && url.pathname === "/usage") {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const body = await readJson(req, res);
      if (body === undefined) return;
      try {
        const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
        if (!sessionKey) throw new Error("usage requires sessionKey");
        const usage = normalizeUsage(body.usage);
        if (!usage) throw new Error("usage requires a non-empty usage object");
        const sess = store.session.resolveKey(sessionKey);
        if (!sess) { json(res, 404, { error: `no session: ${sessionKey}` }); return; }
        const live = store.db.prepare(
          "SELECT id FROM attempts WHERE item_id=? AND ended_at IS NULL ORDER BY attempt_no DESC LIMIT 1"
        ).get(sess.itemId);
        const turnRef = typeof body.turnRef === "string" && body.turnRef.trim() !== "" ? body.turnRef.trim() : null;
        const id = store.usage.record({
          harness: sess.harness,
          agent: sess.agentId,
          session: sess.externalSessionId,
          itemId: sess.itemId,
          sessionId: sess.sessionId,
          attemptId: live?.id ?? null,
          usage,
          source: "api",
          turnRef,
        });
        json(res, 201, { ok: true, id, itemId: sess.itemId, duplicate: id === null });
      } catch (err) {
        json(res, 400, { error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/capabilities") {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const rows = store.capability.list()
        .filter((row) => row.known)
        .map(({ name, enabled }) => ({ name, enabled }));
      json(res, 200, rows);
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/capabilities/")) {
      if (unauthorized(req)) { json(res, 401, { error: "unauthorized" }); return; }
      const name = decodeURIComponent(url.pathname.slice("/capabilities/".length));
      const itemId = url.searchParams.get("item");
      if (!name || !itemId) {
        json(res, 400, { error: "capability read requires /capabilities/:name?item=ITEM" });
        return;
      }
      if (!store.itemKindOf(itemId)) { json(res, 404, { error: `not found: ${itemId}` }); return; }
      const read = store.capability.read(name, itemId);
      if (!read) { json(res, 404, { error: `unknown capability: ${name}` }); return; }
      json(res, 200, read);
      return;
    }
    json(res, 404, { error: "not found" });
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
            for (const controller of activeHitlWaits) controller.abort();
            server.close(() => { serveLock.release(); res(); });
          }),
      });
    });
  });
}
