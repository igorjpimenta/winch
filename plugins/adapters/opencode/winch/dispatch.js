// dispatch.js — local HTTP receiver plus recovery reconciliation for OpenCode.
//
// Winch POSTs a wake to this plugin's loopback listener and gets 202. The
// listener only starts a turn; the MCP claim is the work guard, so duplicate
// delivery is harmless. The reconciler handles restarts.

import http from "node:http";

export const DEFAULT_DISPATCH_URL = "http://127.0.0.1:38293";
const MAX_BODY_BYTES = 1024 * 1024;
const INFLIGHT_TTL_MS = 35 * 60 * 1000;
// Shared across dispatch instances in one process: the host calls setup()
// once per session, and every instance reconciles against the same core.
const inFlight = new Map();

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

function dispatchAuthHeaders() {
  const headers = { "content-type": "application/json" };
  const token = String(process.env.WINCH_DISPATCH_TOKEN ?? "").trim();
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

// Best-effort by design: any failure returns null and the session starts
// without a workspace, because a missed read must not lose the wake.
export async function workspaceCwd({ baseUrl, itemId, capabilities, logger = console, timeoutMs = 3000 }) {
  if (!itemId || !Array.isArray(capabilities) || !capabilities.includes("workspace")) return null;
  try {
    const url = `${String(baseUrl).replace(/\/+$/, "")}/capabilities/workspace?item=${encodeURIComponent(itemId)}`;
    const res = await fetch(url, { headers: dispatchAuthHeaders(), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = (await res.json())?.data;
    // A row can outlive its directory (manual delete, unmounted volume); using
    // that path as the session cwd would fail the spawn and drop the wake.
    if (typeof data?.path !== "string" || data.path === "" || data.exists === false) return null;
    return data.path;
  } catch (err) {
    logger?.warn?.(`winch: workspace for ${itemId} unavailable: ${err?.message ?? err}`);
    return null;
  }
}

// Same contract as workspaceCwd: a missed read must not lose the wake. The
// repo is preferred only when a checkout exists; a bound but uncloned task
// still starts in its workspace.
export async function repoContext({ baseUrl, itemId, capabilities, logger = console, timeoutMs = 3000 }) {
  if (!itemId || !Array.isArray(capabilities) || !capabilities.includes("repo")) return null;
  try {
    const url = `${String(baseUrl).replace(/\/+$/, "")}/capabilities/repo?item=${encodeURIComponent(itemId)}`;
    const res = await fetch(url, { headers: dispatchAuthHeaders(), signal: AbortSignal.timeout(timeoutMs) });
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

export async function repoCwd(opts) {
  const repo = await repoContext(opts);
  return repo?.exists ? repo.path : null;
}

// The wake is the only moment the agent can be told, for free, where it is.
// A bound task without a tree says so in the prompt instead of quietly
// starting in the workspace.
export async function sessionContext(opts) {
  const repo = await repoContext(opts);
  const logger = opts.logger ?? console;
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

export async function sessionCwd(opts) {
  return (await sessionContext(opts)).cwd;
}

function wakeMessage({ itemId, kind, admissionId, attemptNo, leaseEpoch }) {
  if (kind === "story" || kind === "append" || kind === "review") {
    return `Call backlog_accept_wake with admissionId "${admissionId}", attemptNo ${attemptNo}, and leaseEpoch ${leaseEpoch ?? 0} before working on ${itemId}.`;
  }
  // A bare item id is not a prompt: the agent must be told to claim, or it
  // answers conversationally and the admission never leaves offered.
  return `Claim task ${itemId} with backlog_claim (taskId "${itemId}"), then work it to completion.`;
}

export async function registerExecutor({ baseUrl, harness, consumerId, executorId, url, bearer, fresh = false, timeoutMs = 5000 }) {
  const res = await fetch(`${String(baseUrl).replace(/\/+$/, "")}/dispatch/register`, {
    method: "POST",
    headers: dispatchAuthHeaders(),
    body: JSON.stringify({ harness, consumerId, executorId, instanceId: executorId, url, bearer, fresh }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`dispatch register ${res.status}`);
  return res.json();
}

export async function recoverOnce({ baseUrl, harness, consumerId, executorId, wake, started, logger = console, timeoutMs = 5000 }) {
  const res = await fetch(`${String(baseUrl).replace(/\/+$/, "")}/dispatch/recover`, {
    method: "POST",
    headers: dispatchAuthHeaders(),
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
        const { cwd, note } = await sessionContext({ baseUrl, itemId: row.task.id, capabilities: row.capabilities, logger });
        const prompt = resumePrompt(row);
        return wake({
          key,
          agent: row.task.assignee_agent,
          message: note ? `${prompt}\n\n${note}` : prompt,
          sessionKey: row.task.id,
          kind: "resume",
          itemId: row.task.id,
          attemptId: row.attemptId,
          attemptNo: row.attemptNo ?? null,
          sessionId: row.sessionId ?? null,
          externalSessionId: row.externalSessionId ?? null,
          recoveredSessionKey: row.sessionKey ?? null,
          leaseEpoch: row.leaseEpoch ?? 0,
          capabilities: row.capabilities ?? [],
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
        const { cwd, note } = await sessionContext({ baseUrl, itemId: row.itemId, capabilities: row.capabilities, logger });
        const prompt = wakeMessage(row);
        return wake({
          key,
          agent: row.agent,
          message: note ? `${prompt}\n\n${note}` : prompt,
          kind: row.kind,
          admissionId: row.admissionId,
          attemptNo: row.attemptNo,
          leaseEpoch: row.leaseEpoch ?? 0,
          itemId: row.itemId,
          capabilities: row.capabilities ?? [],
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

export function resumePrompt(row) {
  const taskId = row?.task?.id ?? "(unknown)";
  const attemptId = row?.attemptId ?? null;
  const leaseEpoch = row?.leaseEpoch ?? 0;
  if (!attemptId) {
    return `Repair ${taskId}. The task is in_progress but has no live attempt. Do not call backlog_claim. Call backlog_update with taskId "${taskId}", heartbeat true, and no attemptId so the store repairs the missing attempt. If it returns stale_claim, stop. Then continue from the existing brief.`;
  }
  return `Resume ${taskId} attempt ${attemptId} leaseEpoch ${leaseEpoch}. You already own this task. Do not call backlog_claim. Call backlog_update with taskId "${taskId}", attemptId "${attemptId}", leaseEpoch ${leaseEpoch}, heartbeat true. If it returns stale_claim, stop. Then continue from the existing brief.`;
}

export function startDispatch({ baseUrl = DEFAULT_DISPATCH_URL, harness, consumerId = null, executorId, bearer, wake, logger = console, host = "127.0.0.1", port = 0, reconcileMs = 30000 } = {}) {
  if (!executorId || !bearer) throw new Error("dispatch needs an executor id and bearer");
  const subscriptionId = consumerId || executorId;
  const started = inFlight;
  let closed = false;
  let timer = null;
  let listener = null;

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/wake") {
      json(res, 404, { error: "not found" });
      return;
    }
    const auth = req.headers?.authorization ?? "";
    if (!auth.startsWith("Bearer ") || auth.slice(7) !== bearer) {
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
    if (started.has(key)) {
      json(res, 202, { ok: true, admissionId: body.admissionId, duplicate: true });
      return;
    }
    started.set(key, Date.now());
    Promise.resolve()
      .then(async () => {
        const { cwd, note } = await sessionContext({ baseUrl, itemId: body.itemId, capabilities: body.capabilities, logger });
        const prompt = wakeMessage(body);
        return wake({
          key,
          agent: body.agent,
          message: note ? `${prompt}\n\n${note}` : prompt,
          kind: body.kind,
          admissionId: body.admissionId,
          attemptNo: body.attemptNo,
          leaseEpoch: body.leaseEpoch ?? 0,
          itemId: body.itemId,
          capabilities: body.capabilities ?? [],
          cwd,
        });
      })
      .catch((err) => {
        logger?.warn?.(`winch: wake ${body.itemId} failed: ${err?.message ?? err}`);
      })
      .finally(() => { started.delete(key); });
    json(res, 202, { ok: true, admissionId: body.admissionId });
  });

  let fresh = true;
  const run = async () => {
    if (closed) return;
    try {
      await registerExecutor({
        baseUrl,
        harness,
        consumerId: subscriptionId,
        executorId,
        url: `http://${host}:${listener.address().port}/wake`,
        bearer,
        fresh,
      });
      fresh = false;
    } catch (err) {
      logger?.warn?.(`winch: dispatch register failed: ${err?.message ?? err}`);
      return;
    }
    try {
      await recoverOnce({ baseUrl, harness, consumerId: subscriptionId, executorId, wake, started, logger });
    } catch (err) {
      logger?.warn?.(`winch: dispatch recover failed: ${err?.message ?? err}`);
    }
  };

  const ready = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      listener = server;
      void run();
      if (Number(reconcileMs) > 0) {
        timer = setInterval(() => { void run(); }, Number(reconcileMs));
        timer.unref?.();
      }
      resolve({ port: listener.address().port, executorId, consumerId: subscriptionId });
    });
  });

  return {
    ready,
    get executorId() { return executorId; },
    get consumerId() { return subscriptionId; },
    get port() { return listener?.address()?.port ?? null; },
    close() {
      closed = true;
      if (timer) clearInterval(timer);
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
