// In-memory waiter broker, gate flow and loopback notify helper for ask-gated
// HTTP MCP calls. Poll TTLs are enforced by the waiting gate and durable
// expireStale sweeps; a waiter resolves from notify, timeout, abort or close.

import { approvalFingerprint, canonicalArgs } from "../store/approvals.js";
import { extractApprovalTarget, resolveApprovalOwner, ownerRouteAvailable } from "./owner.js";

export { extractApprovalTarget, resolveApprovalOwner, ownerRouteAvailable };

export function createApprovalBroker() {
  const waiters = new Map();

  function register(approvalId, { signal = null, timeoutMs = null } = {}) {
    const id = String(approvalId);
    let settled = false;
    let settle;
    let timer = null;
    const promise = new Promise((resolve) => { settle = resolve; });
    const entry = {
      resolve(payload) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        timer = null;
        settle(payload);
      },
    };
    const set = waiters.get(id) ?? new Set();
    set.add(entry);
    waiters.set(id, set);
    const onAbort = () => {
      remove();
      entry.resolve({ type: "aborted", approvalId: id });
    };
    function remove() {
      const current = waiters.get(id);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) waiters.delete(id);
    }
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs != null) {
      const ms = Math.max(0, Number(timeoutMs));
      if (Number.isFinite(ms)) {
        if (ms === 0) {
          remove();
          entry.resolve({ type: "timeout", approvalId: id });
        } else {
          timer = setTimeout(() => {
            timer = null;
            remove();
            entry.resolve({ type: "timeout", approvalId: id });
          }, ms);
          timer.unref?.();
        }
      }
    }
    return {
      promise,
      cancel() {
        remove();
        entry.resolve({ type: "aborted", approvalId: id });
      },
      dispose() {
        if (signal) signal.removeEventListener("abort", onAbort);
        if (timer) clearTimeout(timer);
        timer = null;
        remove();
      },
    };
  }

  function notify(approvalId) {
    const id = String(approvalId);
    const set = waiters.get(id);
    if (!set || set.size === 0) return { notified: false, waiters: 0, approvalId: id };
    const entries = [...set];
    waiters.delete(id);
    for (const entry of entries) entry.resolve({ type: "notified", approvalId: id });
    return { notified: true, waiters: entries.length, approvalId: id };
  }

  function close() {
    const ids = [...waiters.keys()];
    for (const id of ids) {
      const set = waiters.get(id);
      waiters.delete(id);
      if (!set) continue;
      for (const entry of set) entry.resolve({ type: "closed", approvalId: id });
    }
  }

  function waiterCount(approvalId = null) {
    if (approvalId != null) return waiters.get(String(approvalId))?.size ?? 0;
    let total = 0;
    for (const set of waiters.values()) total += set.size;
    return total;
  }

  return { register, notify, close, waiterCount };
}

function rejectionResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: true,
  };
}

function pendingPayload(row, extra = {}) {
  return {
    status: "approval_pending",
    code: "approval_pending",
    reason: "approval_pending",
    message: `approval ${row.id} is already pending`,
    approvalId: row.id,
    hitlItemId: row.hitlItemId,
    fingerprint: row.fingerprint,
    toolName: row.toolName,
    targetItemId: row.targetItemId ?? null,
    stage: row.stage ?? null,
    ownerAgent: row.ownerAgent ?? null,
    confidenceThreshold: row.confidenceThreshold ?? null,
    expiresAt: row.expiresAt ?? null,
    requestedAt: row.requestedAt,
    ...extra,
  };
}

function deniedPayload(row) {
  return {
    status: "approval_denied",
    code: "approval_denied",
    reason: "approval_denied",
    message: `approval ${row.id} denied`,
    approvalId: row.id,
    hitlItemId: row.hitlItemId,
    decision: "denied",
    decider: row.decider ?? null,
    note: row.decisionNote ?? null,
    decidedAt: row.decidedAt ?? null,
    targetItemId: row.targetItemId ?? null,
  };
}

function abortedPayload(row) {
  return {
    status: "aborted",
    code: "request_aborted",
    reason: "request_aborted",
    message: `request disconnected while approval ${row.id} was pending`,
    approvalId: row.id,
    hitlItemId: row.hitlItemId,
  };
}

export async function processApprovalGate({
  store,
  broker,
  serverId,
  toolName,
  args,
  origin,
  signal = null,
} = {}) {
  const cleanArgs = canonicalArgs(args);
  const fp = approvalFingerprint({ toolName, args: cleanArgs, origin });
  const targetItemId = extractApprovalTarget(store, cleanArgs);

  const pending = store.approval.findPending(fp);
  if (pending) return { action: "reject", result: rejectionResult(pendingPayload(pending)) };

  const approved = store.approval.findApprovedUnconsumed(fp);
  if (approved) {
    const consumed = store.approval.consume({ approvalId: approved.id, fingerprint: fp });
    if (consumed.ok) return { action: "proceed", approval: consumed.approval };
    const current = store.approval.get(approved.id);
    if (current?.status === "denied") {
      return { action: "reject", result: rejectionResult(deniedPayload(current)) };
    }
    return {
      action: "reject",
      result: rejectionResult({
        status: "rejected",
        code: "approval_consume_failed",
        reason: "approval_consume_failed",
        message: `approval ${approved.id} could not be consumed (${consumed.reason})`,
        approvalId: approved.id,
        hitlItemId: approved.hitlItemId,
      }),
    };
  }

  let created;
  try {
    created = store.approval.createPending({
      toolName,
      args: cleanArgs,
      origin,
      targetItemId,
      serverId,
    });
  } catch (err) {
    if (err?.code === "approval_pending") {
      const existing = err.approval ?? store.approval.findPending(fp);
      if (existing) return { action: "reject", result: rejectionResult(pendingPayload(existing)) };
    }
    if (err?.code === "approval_target_unparkable" || err?.code === "approval_target_not_found") {
      return {
        action: "reject",
        result: rejectionResult({
          status: "rejected",
          code: err.code,
          reason: err.code,
          message: String(err.message ?? err),
          itemId: targetItemId,
          targetItemId,
        }),
      };
    }
    throw err;
  }

  let row = store.approval.get(created.id);
  while (row && row.status === "pending") {
    if (signal?.aborted) return { action: "reject", result: rejectionResult(abortedPayload(row)) };
    let timeoutMs = null;
    if (row.expiresAt != null && (row.stage === "owner" || row.stage === "mirror")) {
      const remaining = Number(row.expiresAt) - Date.now();
      if (remaining <= 0) {
        store.approval.expire({ approvalId: row.id, at: Date.now() });
        row = store.approval.get(row.id);
        continue;
      }
      timeoutMs = remaining;
    }
    const waiter = broker.register(row.id, { signal, timeoutMs });
    try {
      const recheck = store.approval.get(row.id);
      if (recheck && recheck.status !== "pending") {
        row = recheck;
        break;
      }
      const wake = await waiter.promise;
      if (wake?.type === "closed") {
        return {
          action: "reject",
          result: rejectionResult({
            status: "rejected",
            code: "server_closed",
            reason: "server_closed",
            message: `MCP HTTP server closed while approval ${row.id} was pending`,
            approvalId: row.id,
            hitlItemId: row.hitlItemId,
          }),
        };
      }
      if (wake?.type === "aborted" || signal?.aborted) {
        return { action: "reject", result: rejectionResult(abortedPayload(row)) };
      }
      if (wake?.type === "timeout") {
        store.approval.expire({ approvalId: row.id, at: Date.now() });
        row = store.approval.get(row.id);
        continue;
      }
      row = store.approval.get(row.id);
    } finally {
      waiter.dispose();
    }
  }

  if (!row) {
    return {
      action: "reject",
      result: rejectionResult({
        status: "rejected",
        code: "approval_not_found",
        reason: "approval_not_found",
        message: `approval ${created.id} disappeared while waiting`,
        approvalId: created.id,
      }),
    };
  }
  if (row.status === "denied") {
    return { action: "reject", result: rejectionResult(deniedPayload(row)) };
  }
  if (row.status === "approved") {
    if (row.consumedAt != null) {
      return {
        action: "reject",
        result: rejectionResult({
          status: "rejected",
          code: "approval_already_consumed",
          reason: "approval_already_consumed",
          message: `approval ${row.id} was already consumed by another retry`,
          approvalId: row.id,
          hitlItemId: row.hitlItemId,
        }),
      };
    }
    const consumed = store.approval.consume({ approvalId: row.id, fingerprint: fp });
    if (consumed.ok) return { action: "proceed", approval: consumed.approval };
    const current = store.approval.get(row.id);
    if (current?.status === "denied") {
      return { action: "reject", result: rejectionResult(deniedPayload(current)) };
    }
    return {
      action: "reject",
      result: rejectionResult({
        status: "rejected",
        code: "approval_consume_failed",
        reason: "approval_consume_failed",
        message: `approval ${row.id} could not be consumed (${consumed.reason})`,
        approvalId: row.id,
        hitlItemId: row.hitlItemId,
      }),
    };
  }
  return {
    action: "reject",
    result: rejectionResult({
      status: "rejected",
      code: "approval_unknown_state",
      reason: "approval_unknown_state",
      message: `approval ${row.id} ended in unexpected status ${row.status}`,
      approvalId: row.id,
      hitlItemId: row.hitlItemId,
    }),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Commit-then-notify bridge for the CLI. A missing runtime row, connection
 * refusal or no-waiter answer is a successful no-op; any other failure is
 * reported so the CLI can warn and exit nonzero after the decision is kept.
 */
export async function notifyApprovalDecision({
  store,
  approvalId,
  serverId = null,
  fetchImpl = globalThis.fetch,
  retries = 4,
  retryDelayMs = 40,
  timeoutMs = 1000,
} = {}) {
  const endpoints = store?.runtimeEndpoint;
  if (!endpoints) return { ok: true, notified: false, reason: "no_endpoint" };
  let endpoint = serverId ? endpoints.get(serverId) : null;
  if (!endpoint && !serverId) {
    endpoint = endpoints.list().at(-1) ?? null;
  }
  if (!endpoint) return { ok: true, notified: false, reason: "no_endpoint" };
  const url = `${String(endpoint.baseUrl).replace(/\/+$/, "")}/internal/approvals/notify`;
  const attempts = Math.max(1, Number.isInteger(retries) ? retries : 4);
  let lastFailure = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      if (typeof fetchImpl !== "function") throw new Error("fetch unavailable");
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${endpoint.token}`,
        },
        body: JSON.stringify({ approvalId }),
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      if (response?.ok) {
        const notified = body?.notified === true;
        return {
          ok: true,
          notified,
          ...(notified ? {} : { reason: "no_waiter" }),
          status: response.status ?? 200,
          endpointId: endpoint.id,
          waiters: body?.waiters ?? 0,
        };
      }
      lastFailure = {
        ok: false,
        reason: "http_error",
        status: response?.status ?? 0,
        message: `approval notify answered HTTP ${response?.status ?? 0}`,
        endpointId: endpoint.id,
      };
    } catch (err) {
      const codes = [
        err?.code,
        err?.cause?.code,
        ...(Array.isArray(err?.cause?.errors) ? err.cause.errors.map((e) => e?.code) : []),
      ].filter(Boolean);
      const refused = codes.includes("ECONNREFUSED") || /ECONNREFUSED/i.test(String(err?.message ?? err));
      if (refused) {
        return { ok: true, notified: false, reason: "connection_refused", endpointId: endpoint.id };
      }
      lastFailure = {
        ok: false,
        reason: "notify_failed",
        message: String(err?.message ?? err),
        endpointId: endpoint.id,
      };
    }
    if (attempt < attempts) await sleep(retryDelayMs);
  }
  return lastFailure ?? { ok: false, reason: "notify_failed", message: "approval notify failed" };
}
