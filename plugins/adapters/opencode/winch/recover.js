// recover.js — the reconcile pass: re-wake assigned in-progress work after a
// restart. Extracted from dispatch.js for the file-size gate; recoverOnce is
// still exported from dispatch.js.

import { INFLIGHT_TTL_MS, dispatchAuthHeaders, resumePrompt, sessionContext, wakeMessage } from "./dispatch.js";

// One resume row: dedupe, then fire-and-forget the wake; a failed wake
// releases its key so a later recover can retry.
function resumeWake({ row, baseUrl, wake, started, now, logger }) {
  const key = `resume:${row.task.id}:${row.attemptId ?? "none"}`;
  if (started.has(key)) return;
  started.set(key, now);
  Promise.resolve()
    .then(async () => {
      const { cwd, note } = await sessionContext({ baseUrl, itemId: row.task.id, capabilities: row.capabilities, logger });
      const prompt = resumePrompt(row);
      return wake({
        agent: row.task.assignee_agent,
        message: note ? `${prompt}\n\n${note}` : prompt,
        sessionKey: row.task.id,
        kind: "resume",
        itemId: row.task.id,
        attemptId: row.attemptId,
        cwd,
      });
    })
    .catch((err) => {
      started.delete(key);
      logger?.warn?.(`winch: resume ${row.task.id} failed: ${err?.message ?? err}`);
    });
}

// One start row: same contract as resumeWake for a fresh admission. Unlike
// the resume frame, a start wake carries no session key — the host resolves
// the session from the item.
function startWake({ row, baseUrl, wake, started, now, logger }) {
  const key = `start:${row.admissionId}:${row.attemptNo ?? "none"}`;
  if (started.has(key)) return;
  started.set(key, now);
  Promise.resolve()
    .then(async () => {
      const { cwd, note } = await sessionContext({ baseUrl, itemId: row.itemId, capabilities: row.capabilities, logger });
      const prompt = wakeMessage(row);
      return wake({
        agent: row.agent,
        message: note ? `${prompt}\n\n${note}` : prompt,
        kind: row.kind,
        admissionId: row.admissionId,
        attemptNo: row.attemptNo,
        leaseEpoch: row.leaseEpoch ?? 0,
        itemId: row.itemId,
        cwd,
      });
    })
    .catch((err) => {
      started.delete(key);
      logger?.warn?.(`winch: wake ${row.itemId} failed: ${err?.message ?? err}`);
    });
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
    resumeWake({ row, baseUrl, wake, started, now, logger });
  }

  for (const row of body?.start ?? []) {
    if (!row?.admissionId || !row?.itemId) continue;
    startWake({ row, baseUrl, wake, started, now, logger });
  }
  return body;
}

// One reconcile pass; recover failures are logged, never thrown, so the
// timer keeps ticking.
export async function reconcile({ baseUrl, harness, consumerId, executorId, wake, started, logger }) {
  try {
    await recoverOnce({ baseUrl, harness, consumerId, executorId, wake, started, logger });
  } catch (err) {
    logger?.warn?.(`winch: dispatch recover failed: ${err?.message ?? err}`);
  }
}
