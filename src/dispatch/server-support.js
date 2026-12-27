// server-support.js — request plumbing for the dispatch server: body parsing,
// auth, usage normalization, recovery-row preparation, the offer pump and the
// startup event replay.

import http from "node:http";
import { observe, tick as dispatchTick } from "./core.js";
import { deliverDue, deliverWake } from "./delivery.js";
import { ensureWorkspace } from "../capabilities/workspace/index.js";
import { eventsSince, lastEventId, toEventMessage } from "./envelope.js";

const USAGE_NUM = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Unbound sessions have no work_sessions row yet; their key still carries
// harness, agent and external session so the audit row keeps attribution.
export function parseSessionKey(sessionKey) {
  const first = sessionKey.indexOf(":");
  if (first <= 0) return null;
  const second = sessionKey.indexOf(":", first + 1);
  if (second <= first + 1) return null;
  const harness = sessionKey.slice(0, first).trim();
  const agent = sessionKey.slice(first + 1, second).trim();
  const session = sessionKey.slice(second + 1).trim();
  if (!harness || !agent || !session) return null;
  return { harness, agent, session };
}

// Canonical usage shape from the harness. Accepts snake_case aliases so a
// plugin need not match our field names exactly. Returns null when nothing
// numeric/identifiable is present, so the endpoint rejects empty payloads.
export function normalizeUsage(raw) {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return null;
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

export function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function unauthorized(ctx, req) {
  if (!ctx.authToken) return false;
  const auth = req.headers?.authorization ?? "";
  return auth !== `Bearer ${ctx.authToken}`;
}

export async function readJson(ctx, req, res) {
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

// Two pumps over one store double every hand-off: each marks the attempt
// running and posts its own wake, and a start wake and a resume wake carry
// different dedupe keys on the receiver, so both spawn a child. The lock makes
// a second pump a startup error instead of a silent duplicate — enforced by
// claimServeLock in server.js — and `pumping` guards re-entry in one process.
export function makePump({ store, cfg, logger, state, pruneConsumers }) {
  return async function pump() {
    if (state.pumping) return;
    state.pumping = true;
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
      state.pumping = false;
    }
  };
}

export function makeServerContext({ store, cfg, logger, authToken, consumerTtlMs, state, pruneConsumers }) {
  return {
    store, cfg, logger, authToken, consumerTtlMs, state, pruneConsumers,
    pump: makePump({ store, cfg, logger, state, pruneConsumers }),
  };
}

// The listen loop's close() stops the pump timer and the sweeper before the
// server itself, so no wake fires while the socket drains.
export function listenServer(server, { host, listenPort, timer, sweeper, serveLock, state }) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, host, () => {
      resolve({
        port: server.address().port,
        host,
        close: () =>
          new Promise((res) => {
            state.closing = true;
            clearInterval(timer);
            if (sweeper) clearInterval(sweeper);
            server.close(() => { serveLock.release(); res(); });
          }),
      });
    });
  });
}

// Repair any queue gaps from prior writes. `enqueue` is
// idempotent per event, so replaying mints no duplicate wake for a row
// the write hook already admitted.
export function replayEvents(store, cfg, histLimit) {
  let since = 0;
  const cursor = lastEventId(store);
  for (;;) {
    const rows = eventsSince(store, since, histLimit);
    if (!rows.length) break;
    for (const row of rows) observe(store, toEventMessage(store, row), Date.now());
    since = rows[rows.length - 1].id;
    if (since >= cursor) break;
  }
}

function preparedItem(store, prepared, itemId) {
  if (!prepared.has(itemId)) {
    try {
      ensureWorkspace(store, itemId);
      prepared.set(itemId, { capabilities: store.item.get(itemId)?.capabilities ?? [] });
    } catch (error) {
      prepared.set(itemId, { error });
    }
  }
  return prepared.get(itemId);
}

// A directory failure withholds the row and resets its delivery mark, so the
// pump retries instead of handing out a wake with nothing behind it.
export function prepareRecoverRows(store, result, { consumerId, at, logger }) {
  const prepared = new Map();
  const reason = (err) => String(err?.message ?? err);
  const start = [];
  for (const row of result.start ?? []) {
    const p = preparedItem(store, prepared, row.itemId);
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
    const p = preparedItem(store, prepared, itemId);
    if (p.error) {
      store.resume.settle({ itemId, attemptKey: row.attemptKey ?? null, consumerId, at });
      logger?.warn?.(`winch: recover withholding resume ${itemId}: workspace ${reason(p.error)}`);
      continue;
    }
    resume.push({ ...row, capabilities: p.capabilities ?? row.capabilities ?? [] });
  }
  return { ...result, start, resume };
}
