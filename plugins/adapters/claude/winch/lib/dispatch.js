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

// Best-effort by design: any failure returns null and the session starts
// without a workspace, because a missed read must not lose the wake.
export async function workspaceCwd({
  baseUrl = DEFAULT_DISPATCH_URL,
  token = null,
  itemId,
  capabilities,
  logger = null,
  timeoutMs = 3000,
  fetchImpl = fetch,
}) {
  if (!itemId || !Array.isArray(capabilities) || !capabilities.includes("workspace")) return null;
  try {
    const url = `${String(baseUrl).replace(/\/+$/, "")}/capabilities/workspace?item=${encodeURIComponent(itemId)}`;
    const res = await fetchImpl(url, { headers: dispatchAuthHeaders(token), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = (await res.json())?.data;
    if (typeof data?.path !== "string" || data.path === "" || data.exists === false) return null;
    return data.path;
  } catch (err) {
    logger?.warn?.(`winch: workspace for ${itemId} unavailable: ${err?.message ?? err}`);
    return null;
  }
}

// Same contract as workspaceCwd: the repo is preferred only when a checkout
// exists; a bound but uncloned task still starts in its workspace.
export async function repoContext({
  baseUrl = DEFAULT_DISPATCH_URL,
  token = null,
  itemId,
  capabilities,
  logger = null,
  timeoutMs = 3000,
  fetchImpl = fetch,
}) {
  if (!itemId || !Array.isArray(capabilities) || !capabilities.includes("repo")) return null;
  try {
    const url = `${String(baseUrl).replace(/\/+$/, "")}/capabilities/repo?item=${encodeURIComponent(itemId)}`;
    const res = await fetchImpl(url, { headers: dispatchAuthHeaders(token), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = (await res.json())?.data;
    if (typeof data?.path !== "string" || data.path === "") return null;
    return {
      path: data.path,
      key: data.key ?? null,
      branch: data.branch ?? null,
      base: data.base ?? null,
      state: data.state ?? null,
      exists: data.exists === true,
      error: data.error ?? null,
    };
  } catch (err) {
    logger?.warn?.(`winch: repo for ${itemId} unavailable: ${err?.message ?? err}`);
    return null;
  }
}

export async function sessionContext(opts) {
  const repo = await repoContext(opts);
  const logger = opts.logger ?? null;
  if (!repo) return { cwd: await workspaceCwd(opts), note: null };
  if (repo.exists) {
    return { cwd: repo.path, note: `Worktree: ${repo.key} on ${repo.branch} (base ${repo.base}) at ${repo.path}.` };
  }
  const why = repo.error ? `: ${repo.error}` : "";
  logger?.warn?.(`winch: ${opts.itemId} is bound to ${repo.key} but has no worktree (state ${repo.state}${why})`);
  return {
    cwd: await workspaceCwd(opts),
    note: `Note: this task is bound to ${repo.key} but has no worktree (state ${repo.state}${why}). You are in the workspace, not the checkout.`,
  };
}

// Returns a Node HTTP handler for POST /wake. A wake only starts one headless
// child per admission/attempt; the socket bearer is the receiver token.
export function createWakeHandler({
  bearer,
  wake,
  started = new Map(),
  logger = null,
  baseUrl = DEFAULT_DISPATCH_URL,
  token = null,
  fetchImpl = fetch,
} = {}) {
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
      .then(async () => {
        const { cwd, note } = await sessionContext({
          baseUrl,
          token,
          itemId: body.itemId,
          capabilities: body.capabilities,
          logger,
          fetchImpl,
        });
        const prompt = wakeMessage(body);
        return wake({
          agent: body.agent,
          message: note ? `${prompt}\n\n${note}` : prompt,
          sessionKey: body.itemId,
          kind: body.kind,
          itemId: body.itemId,
          admissionId: body.admissionId,
          attemptNo: body.attemptNo ?? null,
          leaseEpoch: body.leaseEpoch ?? 0,
          eventId: body.eventId ?? null,
          capabilities: Array.isArray(body.capabilities) ? body.capabilities : [],
          cwd,
        });
      })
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
      .then(async () => {
        const { cwd, note } = await sessionContext({
          baseUrl,
          token,
          itemId: row.task.id,
          capabilities: row.capabilities,
          logger,
          fetchImpl,
        });
        const prompt = resumePrompt(row);
        return wake({
          agent: row.task.assignee_agent,
          message: note ? `${prompt}\n\n${note}` : prompt,
          sessionKey: row.task.id,
          kind: "resume",
          itemId: row.task.id,
          attemptId: row.attemptId ?? null,
          attemptNo: row.attemptNo ?? null,
          sessionId: row.sessionId ?? null,
          externalSessionId: row.externalSessionId ?? null,
          recoveredSessionKey: row.sessionKey ?? null,
          leaseEpoch: row.leaseEpoch ?? 0,
          capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
          cwd,
        });
      })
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
      .then(async () => {
        const { cwd, note } = await sessionContext({
          baseUrl,
          token,
          itemId: row.itemId,
          capabilities: row.capabilities,
          logger,
          fetchImpl,
        });
        const prompt = wakeMessage(row);
        return wake({
          agent: row.agent,
          message: note ? `${prompt}\n\n${note}` : prompt,
          sessionKey: row.itemId,
          kind: row.kind,
          itemId: row.itemId,
          admissionId: row.admissionId,
          attemptNo: row.attemptNo ?? null,
          leaseEpoch: row.leaseEpoch ?? 0,
          eventId: row.eventId ?? null,
          capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
          cwd,
        });
      })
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
  attemptNo = null,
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
      body: JSON.stringify({ type: "settle", admissionId, itemId, attemptId, attemptNo, consumerId }),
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
