// server-routes.js — the dispatch server's HTTP endpoints and the listen
// loop. Every handler gets the shared context (store, config, pump) so the
// routing stays a thin dispatch.

import http from "node:http";
import { recover } from "./core.js";
import { StaleRegistrationError } from "../store/webhook.js";
import {
  json,
  unauthorized,
  readJson,
  parseSessionKey,
  normalizeUsage,
  prepareRecoverRows,
  listenServer,
} from "./server-support.js";
import { findSessionByKey, findLiveAttempt } from "./server.js";

export async function handleRequest(ctx, req, res) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/dispatch/register") return registerRoute(ctx, req, res);
  if (req.method === "POST" && url.pathname === "/dispatch/notify") return notifyRoute(ctx, req, res);
  if (req.method === "POST" && url.pathname === "/dispatch/recover") return recoverRoute(ctx, req, res);
  if (req.method === "POST" && url.pathname === "/usage") return usageRoute(ctx, req, res);
  if (req.method === "POST" && url.pathname === "/tool-use") return toolUseRoute(ctx, req, res);
  if (req.method === "GET" && url.pathname === "/capabilities") return capabilitiesRoute(ctx, req, res);
  if (req.method === "GET" && url.pathname.startsWith("/capabilities/")) return capabilityItemRoute(ctx, req, res, url);
  json(res, 404, { error: "not found" });
}

export function serveHttp(ctx, { host, listenPort, pollMs, sweeper, serveLock }) {
  const server = http.createServer((req, res) => { void handleRequest(ctx, req, res); });
  const timer = setInterval(() => { if (ctx.state.closing) return; void ctx.pump(); }, pollMs);
  if (typeof timer.unref === "function") timer.unref();
  return listenServer(server, { host, listenPort, timer, sweeper, serveLock, state: ctx.state });
}

function registerConsumer(ctx, body) {
  const harness = typeof body.harness === "string" ? body.harness.trim() : "";
  const executorId = typeof body.executorId === "string" ? body.executorId.trim() : "";
  const consumerId = typeof body.consumerId === "string" ? body.consumerId.trim() : "";
  const instanceId = typeof body.instanceId === "string" ? body.instanceId.trim() : "";
  const fresh = body.fresh === true;
  if (!harness || (!consumerId && !executorId)) throw new Error("dispatch registration requires harness and consumerId or executorId");
  const id = consumerId || executorId;
  return ctx.store.webhook.upsert({
    topic: "dispatch",
    id,
    harness,
    executorId: executorId || null,
    instanceId: instanceId || executorId || id,
    url: body.url,
    bearer: body.bearer,
    timeoutMs: body.timeoutMs ?? null,
    leaseMs: ctx.consumerTtlMs,
    managed: true,
    fresh,
  });
}

function registerError(res, err) {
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

async function registerRoute(ctx, req, res) {
  if (unauthorized(ctx, req)) { json(res, 401, { error: "unauthorized" }); return; }
  const body = await readJson(ctx, req, res);
  if (body === undefined) return;
  try {
    const row = registerConsumer(ctx, body);
    json(res, 201, {
      ok: true, topic: row.topic, id: row.id, harness: row.harness,
      executorId: row.executorId, instanceId: row.instanceId,
      generation: row.generation, leaseUntil: row.leaseUntil,
    });
    void ctx.pump();
  } catch (err) {
    registerError(res, err);
  }
}

function settleNotify(ctx, body) {
  const consumerId = typeof body.consumerId === "string" && body.consumerId ? body.consumerId : null;
  if (typeof body.admissionId === "string" && body.admissionId) {
    ctx.store.delivery.settle({
      admissionId: body.admissionId,
      attemptNo: Number.isInteger(body.attemptNo) ? body.attemptNo : null,
      consumerId,
      at: Date.now(),
    });
  } else if (typeof body.itemId === "string" && body.itemId) {
    ctx.store.resume.settle({
      itemId: body.itemId,
      attemptKey: typeof body.attemptId === "string" && body.attemptId ? body.attemptId : null,
      consumerId,
      at: Date.now(),
    });
  }
}

async function notifyRoute(ctx, req, res) {
  if (unauthorized(ctx, req)) { json(res, 401, { error: "unauthorized" }); return; }
  const body = await readJson(ctx, req, res);
  if (body === undefined) return;
  if (body?.type === "settle") settleNotify(ctx, body);
  json(res, 202, { ok: true });
  void ctx.pump();
}

async function recoverRoute(ctx, req, res) {
  if (unauthorized(ctx, req)) { json(res, 401, { error: "unauthorized" }); return; }
  const body = await readJson(ctx, req, res);
  if (body === undefined) return;
  try {
    const at = Date.now();
    const consumerId = String(body.consumerId ?? "").trim() || null;
    const result = recover(ctx.store, {
      harness: String(body.harness ?? "").trim(),
      consumerId,
      at,
      config: ctx.cfg,
      mutate: true,
    });
    json(res, 200, prepareRecoverRows(ctx.store, result, { consumerId, at, logger: ctx.logger }));
  } catch (err) {
    json(res, 400, { error: String(err?.message ?? err) });
  }
}

function parseUsageInput(body) {
  const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
  if (!sessionKey) throw new Error("usage requires sessionKey");
  const usage = normalizeUsage(body.usage);
  if (!usage) throw new Error("usage requires a non-empty usage object");
  return { sessionKey, usage };
}

function recordUsage(store, { sess, live, usage, body }) {
  const turnRef = typeof body.turnRef === "string" && body.turnRef.trim() !== "" ? body.turnRef.trim() : null;
  const id = store.usage.record({
    harness: sess.harness,
    agent: sess.agent_id,
    session: sess.external_session_id,
    itemId: sess.item_id,
    sessionId: sess.id,
    attemptId: live,
    usage,
    source: "api",
    turnRef,
  });
  return { ok: true, id, itemId: sess.item_id, duplicate: id === null };
}

async function usageRoute(ctx, req, res) {
  if (unauthorized(ctx, req)) { json(res, 401, { error: "unauthorized" }); return; }
  const body = await readJson(ctx, req, res);
  if (body === undefined) return;
  try {
    const { sessionKey, usage } = parseUsageInput(body);
    const sess = findSessionByKey(ctx.store, sessionKey);
    if (!sess) { json(res, 404, { error: `no session: ${sessionKey}` }); return; }
    const live = findLiveAttempt(ctx.store, sess.item_id);
    json(res, 201, recordUsage(ctx.store, { sess, live: live?.id ?? null, usage, body }));
  } catch (err) {
    json(res, 400, { error: String(err?.message ?? err) });
  }
}

function parseToolUseInput(body) {
  const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
  if (!sessionKey) throw new Error("tool-use requires sessionKey");
  const tool = typeof body.tool === "string" ? body.tool.trim() : "";
  if (!tool) throw new Error("tool-use requires tool");
  const command = typeof body.command === "string" ? body.command.trim().slice(0, 4000) : "";
  if (!command) throw new Error("tool-use requires command");
  const callRef = typeof body.callRef === "string" && body.callRef.trim() !== "" ? body.callRef.trim() : null;
  return { sessionKey, tool, command, callRef };
}

function toolUseTarget(store, sess, sessionKey) {
  let identity;
  let itemId = null;
  let sessionId = null;
  let attemptId = null;
  if (sess) {
    identity = { harness: sess.harness, agent: sess.agent_id, session: sess.external_session_id };
    itemId = sess.item_id;
    sessionId = sess.id;
    const live = findLiveAttempt(store, sess.item_id);
    attemptId = live?.id ?? null;
  } else {
    const parsed = parseSessionKey(sessionKey);
    if (!parsed) throw new Error("tool-use requires sessionKey in harness:agent:session form");
    identity = parsed;
  }
  return { identity, itemId, sessionId, attemptId };
}

function recordToolUse(store, { identity, itemId, sessionId, attemptId, input }) {
  const id = store.toolUse.record({
    itemId, sessionId, attemptId,
    harness: identity.harness,
    agent: identity.agent,
    session: identity.session,
    tool: input.tool, command: input.command, callRef: input.callRef,
    source: "hook",
  });
  return { ok: true, id, itemId, sessionKey: input.sessionKey, duplicate: id === null };
}

async function toolUseRoute(ctx, req, res) {
  if (unauthorized(ctx, req)) { json(res, 401, { error: "unauthorized" }); return; }
  const body = await readJson(ctx, req, res);
  if (body === undefined) return;
  try {
    const input = parseToolUseInput(body);
    const sess = findSessionByKey(ctx.store, input.sessionKey);
    const target = toolUseTarget(ctx.store, sess, input.sessionKey);
    json(res, 201, recordToolUse(ctx.store, { ...target, input }));
    ctx.logger?.info?.(`winch: tool ${input.tool} from ${input.sessionKey}`);
  } catch (err) {
    json(res, 400, { error: String(err?.message ?? err) });
  }
}

async function capabilitiesRoute(ctx, req, res) {
  if (unauthorized(ctx, req)) { json(res, 401, { error: "unauthorized" }); return; }
  const rows = ctx.store.capability.list()
    .filter((row) => row.known)
    .map(({ name, enabled }) => ({ name, enabled }));
  json(res, 200, rows);
}

async function capabilityItemRoute(ctx, req, res, url) {
  if (unauthorized(ctx, req)) { json(res, 401, { error: "unauthorized" }); return; }
  const name = decodeURIComponent(url.pathname.slice("/capabilities/".length));
  const itemId = url.searchParams.get("item");
  if (!name || !itemId) {
    json(res, 400, { error: "capability read requires /capabilities/:name?item=ITEM" });
    return;
  }
  if (!ctx.store.itemKindOf(itemId)) { json(res, 404, { error: `not found: ${itemId}` }); return; }
  const read = ctx.store.capability.read(name, itemId);
  if (!read) { json(res, 404, { error: `unknown capability: ${name}` }); return; }
  json(res, 200, read);
}
