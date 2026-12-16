// dispatch.js — HTTP wake receiver and dispatch register/recover/settle/usage
// calls for the Claude sidecar. Signatures mirror the winch webhook server.

import { DEFAULT_DISPATCH_URL, dispatchAuthHeaders } from "./config.js";

export { DEFAULT_DISPATCH_URL };

const MAX_BODY_BYTES = 1024 * 1024;
const INFLIGHT_TTL_MS = 35 * 60 * 1000;

export function wakeMessage({ itemId, kind, admissionId, attemptNo, leaseEpoch }) {
  if (kind === "story" || kind === "append" || kind === "review") {
    return `Call backlog_accept_wake with admissionId "${admissionId}", attemptNo ${attemptNo}, and leaseEpoch ${leaseEpoch ?? 0} before working on ${itemId}.`;
  }
  return `Claim task ${itemId} with backlog_claim (taskId "${itemId}"), then work it to completion.`;
}

export function resumePrompt(row) {
  const taskId = row?.task?.id ?? "(unknown)";
  const attemptId = row?.attemptId ?? null;
  const leaseEpoch = row?.leaseEpoch ?? 0;
  if (!attemptId) {
    return `Repair ${taskId}. The task is in_progress but has no live attempt. Do not call backlog_claim. Call backlog_update with taskId "${taskId}", heartbeat true, and no attemptId so the store repairs the missing attempt. If it returns stale_claim, stop. Then continue from the existing brief.`;
  }
  return `Resume ${taskId} attempt ${attemptId} leaseEpoch ${leaseEpoch}. You already own this task. Do not call backlog_claim. Call backlog_update with taskId "${taskId}", attemptId "${attemptId}", leaseEpoch ${leaseEpoch}, heartbeat true. If it returns stale_claim, stop. Then continue from the existing brief.`;
}

function readJson(req, res) {
  return (async () => {
    let size = 0;
    let raw = "";
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        res.statusCode = 413;
        res.end(JSON.stringify({ error: "body too large" }));
        return undefined;
      }
      raw += chunk;
    }
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "invalid json body" }));
      return undefined;
    }
  })();
}

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

// Returns a Node HTTP handler for POST /wake. A wake only starts one headless
// child per admission/attempt; the socket bearer is the receiver token.
export function createWakeHandler({ bearer, wake, started = new Map(), logger = null } = {}) {
  return async function handler(req, res) {
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.setHeader("allow", "POST");
      res.end(JSON.stringify({ error: "method not allowed" }));
      return;
    }
    const auth = req.headers?.authorization ?? "";
    if (!bearer || !auth.startsWith("Bearer ") || auth.slice(7) !== bearer) {
      json(res, 401, { error: "unauthorized" });
      return;
    }
    const body = await readJson(req, res);
    if (body === undefined) return;
    if (body?.type === "ping") {
      json(res, 200, { ok: true, test: true });
      return;
    }
    if (body?.type !== "wake" || !body.admissionId || !body.itemId || !body.agent) {
      json(res, 400, { error: "wake payload requires admissionId, itemId, agent" });
      return;
    }
    if (body.execution === "standby") {
      json(res, 202, { ok: true, admissionId: body.admissionId, standby: true });
      return;
    }
    const key = `start:${body.admissionId}:${body.attemptNo ?? "none"}`;
    const now = Date.now();
    for (const [k, at] of started) if (now - at > INFLIGHT_TTL_MS) started.delete(k);
    if (started.has(key)) {
      json(res, 202, { ok: true, admissionId: body.admissionId, duplicate: true });
      return;
    }
    started.set(key, now);
    Promise.resolve()
      .then(() => wake({
        agent: body.agent,
        message: wakeMessage(body),
        sessionKey: body.itemId,
        kind: body.kind,
        itemId: body.itemId,
        admissionId: body.admissionId,
        attemptNo: body.attemptNo ?? null,
        leaseEpoch: body.leaseEpoch ?? 0,
        eventId: body.eventId ?? null,
      }))
      .catch((err) => {
        logger?.warn?.(`winch: wake ${body.itemId} failed: ${err?.message ?? err}`);
      })
      .finally(() => { started.delete(key); });
    json(res, 202, { ok: true, admissionId: body.admissionId });
  };
}

export async function registerExecutor({
  baseUrl = DEFAULT_DISPATCH_URL,
  harness,
  consumerId,
  executorId,
  url,
  bearer,
  token = null,
  fresh = false,
  timeoutMs = 5000,
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/dispatch/register`, {
    method: "POST",
    headers: dispatchAuthHeaders(token),
    body: JSON.stringify({ harness, consumerId, executorId, instanceId: executorId, url, bearer, fresh }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`dispatch register ${res.status}`);
  return res.json();
}

export async function recoverOnce({
  baseUrl = DEFAULT_DISPATCH_URL,
  harness,
  consumerId,
  executorId,
  token = null,
  wake,
  started = new Map(),
  logger = null,
  timeoutMs = 5000,
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/dispatch/recover`, {
    method: "POST",
    headers: dispatchAuthHeaders(token),
    body: JSON.stringify({ harness, consumerId, executorId }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`dispatch recover ${res.status}`);
  const body = await res.json();
  const now = Date.now();
  for (const [key, at] of started) if (now - at > INFLIGHT_TTL_MS) started.delete(key);

  for (const row of body?.resume ?? []) {
    if (!row?.task?.id) continue;
    const key = `resume:${row.task.id}:${row.attemptId ?? "none"}`;
    if (started.has(key)) continue;
    started.set(key, now);
    Promise.resolve()
      .then(() => wake({
        agent: row.task.assignee_agent,
        message: resumePrompt(row),
        sessionKey: row.task.id,
        kind: "resume",
        itemId: row.task.id,
        attemptId: row.attemptId ?? null,
        sessionId: row.sessionId ?? null,
        externalSessionId: row.externalSessionId ?? null,
        recoveredSessionKey: row.sessionKey ?? null,
        leaseEpoch: row.leaseEpoch ?? 0,
      }))
      .catch((err) => {
        logger?.warn?.(`winch: resume ${row.task.id} failed: ${err?.message ?? err}`);
      })
      .finally(() => { started.delete(key); });
  }

  for (const row of body?.start ?? []) {
    if (!row?.admissionId || !row?.itemId) continue;
    const key = `start:${row.admissionId}:${row.attemptNo ?? "none"}`;
    if (started.has(key)) continue;
    started.set(key, now);
    Promise.resolve()
      .then(() => wake({
        agent: row.agent,
        message: wakeMessage(row),
        sessionKey: row.itemId,
        kind: row.kind,
        itemId: row.itemId,
        admissionId: row.admissionId,
        attemptNo: row.attemptNo ?? null,
        leaseEpoch: row.leaseEpoch ?? 0,
        eventId: row.eventId ?? null,
      }))
      .catch((err) => {
        logger?.warn?.(`winch: wake ${row.itemId} failed: ${err?.message ?? err}`);
      })
      .finally(() => { started.delete(key); });
  }
  return body;
}

export function postSettle({
  baseUrl = DEFAULT_DISPATCH_URL,
  admissionId = null,
  itemId = null,
  attemptId = null,
  consumerId = null,
  token = null,
  logger = null,
  timeoutMs = 3000,
  fetchImpl = fetch,
}) {
  if (!admissionId && !itemId) return Promise.resolve();
  return Promise.resolve()
    .then(() => fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/dispatch/notify`, {
      method: "POST",
      headers: dispatchAuthHeaders(token),
      body: JSON.stringify({ type: "settle", admissionId, itemId, attemptId, consumerId }),
      signal: AbortSignal.timeout(timeoutMs),
    }))
    .then((res) => {
      if (!res.ok) logger?.warn?.(`winch: settle ${admissionId ?? itemId} returned ${res.status}`);
      return res;
    })
    .catch((err) => logger?.warn?.(`winch: settle ${admissionId ?? itemId} failed: ${err?.message ?? err}`));
}

export async function postUsage({
  baseUrl = DEFAULT_DISPATCH_URL,
  token = null,
  body,
  logger = null,
  timeoutMs = 2000,
  fetchImpl = fetch,
}) {
  if (!body) return false;
  try {
    const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/usage`, {
      method: "POST",
      headers: dispatchAuthHeaders(token),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      logger?.warn?.(`winch: wake usage report ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    logger?.warn?.(`winch: wake usage report failed: ${err?.message ?? err}`);
    return false;
  }
}
