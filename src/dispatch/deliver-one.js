// deliver-one.js — one outbound wake delivery: the owner pre-checks, the HTTP
// POST, and the retry/dead decision on a failed answer.

import { ensureWorkspace } from "../capabilities/workspace/index.js";
import { wakePayload } from "./delivery.js";

const DEFAULT_TIMEOUT_MS = 3000;
const MAX_BODY_CHARS = 500;

async function postWake(endpoint, payload, timeoutMs) {
  const headers = { "content-type": "application/json" };
  if (endpoint.bearer) headers.authorization = `Bearer ${endpoint.bearer}`;
  try {
    const res = await fetch(endpoint.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text().catch(() => "");
    return { id: endpoint.id, status: res.status, body: text.slice(0, MAX_BODY_CHARS) };
  } catch (err) {
    return { id: endpoint.id, status: 0, error: String(err?.message ?? err) };
  }
}

function permanent(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429;
}

function deliveryPreflight(store, delivery, row, { config, at }) {
  const endpoint = store.webhook.get({ topic: "dispatch", id: delivery.consumer_id });
  if (!endpoint || endpoint.state === "disabled") {
    store.delivery.markDead(delivery.id, { error: "consumer disabled", at });
    store.delivery.recordAttempt({ deliveryId: delivery.id, attemptNo: delivery.attempts + 1, status: "dead", error: "consumer disabled", at });
    return { error: { ok: false, consumerId: delivery.consumer_id, status: 0, error: "consumer disabled" } };
  }
  const settleAfter = at - (config.dispatchDeliveryLeaseMs ?? 300000);
  if (store.delivery.isRunning(delivery.admission_id, { consumerId: delivery.consumer_id, after: settleAfter })) {
    // A re-offer bumped attemptNo while this consumer's child for the same
    // admission is still alive; the wake would stack a second process.
    store.delivery.cancelForAttempt(delivery.admission_id, delivery.attempt_no, { at });
    return { error: { ok: false, consumerId: delivery.consumer_id, status: 0, error: "admission running" } };
  }
  if (store.delivery.runningCount(delivery.consumer_id, { after: settleAfter }) >= (config.dispatchWakeMax ?? 8)) {
    store.delivery.defer(delivery.id, { nextAt: at + 1000, at });
    return { error: { ok: false, consumerId: delivery.consumer_id, status: 0, error: "wake window full" } };
  }
  if (row.active_consumer_id !== delivery.consumer_id) {
    // Ownership moved after this row was queued; the successor has its own
    // delivery, so this one must not reach a non-owner.
    store.delivery.markDead(delivery.id, { error: "not the attempt owner", at });
    store.delivery.recordAttempt({ deliveryId: delivery.id, attemptNo: delivery.attempts + 1, status: "cancelled", error: "not the attempt owner", at });
    return { error: { ok: false, consumerId: delivery.consumer_id, status: 0, error: "not the attempt owner" } };
  }
  return { endpoint };
}

function workspaceGuard(store, delivery, row, { config, logger, at }) {
  // The directory exists before the wake leaves. A failure is the delivery's,
  // not the endpoint's: the receiver is healthy, the directory is not.
  try {
    ensureWorkspace(store, row.item_id);
    return null;
  } catch (err) {
    const error = `workspace: ${err?.message ?? err}`;
    const attempts = delivery.attempts + 1;
    const maxAttempts = config.dispatchDeliveryMaxAttempts ?? 5;
    if (attempts >= maxAttempts) {
      store.delivery.markDead(delivery.id, { error, at });
      store.delivery.recordAttempt({ deliveryId: delivery.id, attemptNo: attempts, status: "dead", error, at });
    } else {
      const base = config.dispatchDeliveryBackoffMs ?? 30000;
      const max = config.dispatchDeliveryMaxBackoffMs ?? 300000;
      const nextAt = at + Math.min(max, base * 2 ** Math.max(0, attempts - 1));
      store.delivery.markRetry(delivery.id, { error, nextAt, at });
      store.delivery.recordAttempt({ deliveryId: delivery.id, attemptNo: attempts, status: "retry", error, at });
    }
    logger?.warn?.(`winch: dispatch wake ${row.id} deferred: ${error}`);
    return { ok: false, consumerId: delivery.consumer_id, status: 0, error, execution: "active" };
  }
}

function deliveryFailure(store, delivery, row, { endpoint, result, config, logger, at }) {
  const attempts = delivery.attempts + 1;
  const maxAttempts = config.dispatchDeliveryMaxAttempts ?? 5;
  const disabled = permanent(result.status) || attempts >= maxAttempts;
  const after = store.webhook.recordFailure({
    topic: "dispatch",
    id: endpoint.id,
    status: result.status,
    error: result.error ?? result.body ?? null,
    permanent: disabled,
    threshold: config.dispatchDeliveryFailureThreshold ?? 4,
    at,
  });
  if (disabled || after?.state === "disabled") {
    store.delivery.markDead(delivery.id, { status: result.status, error: result.error ?? result.body ?? null, at });
    store.delivery.recordAttempt({ deliveryId: delivery.id, attemptNo: attempts, status: "dead", responseStatus: result.status, error: result.error ?? result.body ?? null, at });
  } else {
    const base = config.dispatchDeliveryBackoffMs ?? config.dispatchOfferBackoffMs ?? 30000;
    const max = config.dispatchDeliveryMaxBackoffMs ?? config.dispatchOfferMaxBackoffMs ?? 300000;
    const nextAt = at + Math.min(max, base * 2 ** Math.max(0, attempts - 1));
    store.delivery.markRetry(delivery.id, { status: result.status, error: result.error ?? result.body ?? null, nextAt, at });
    store.delivery.recordAttempt({ deliveryId: delivery.id, attemptNo: attempts, status: "retry", responseStatus: result.status, error: result.error ?? result.body ?? null, at });
  }
  logger?.warn?.(`winch: dispatch wake ${row.id} -> ${endpoint.id} failed (${result.status || result.error})${disabled ? " disabled" : ""}`);
  return { ok: false, consumerId: endpoint.id, status: result.status, error: result.error ?? result.body ?? null, execution: "active" };
}

export async function deliverOne(store, delivery, row, { config, logger, at }) {
  const pre = deliveryPreflight(store, delivery, row, { config, at });
  if (pre.error) return pre.error;
  const { endpoint } = pre;
  const blocked = workspaceGuard(store, delivery, row, { config, logger, at });
  if (blocked) return blocked;
  const execution = "active";
  const payload = wakePayload(row, {
    offerMs: config.dispatchOfferMs,
    execution,
    leaseEpoch: row.lease_epoch ?? 0,
    capabilities: store.item.get(row.item_id)?.capabilities ?? [],
  });
  const timeout = endpoint.timeoutMs ?? config.webhookTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const result = await postWake(endpoint, payload, timeout);
  const ok = result.status >= 200 && result.status < 300;

  if (ok) {
    store.delivery.markDelivered(delivery.id, { status: result.status, at });
    store.delivery.recordAttempt({ deliveryId: delivery.id, attemptNo: delivery.attempts + 1, status: "delivered", responseStatus: result.status, at });
    store.dispatchEvent.markPublished({ admissionId: row.id, attemptNo: row.attempt_no, at });
    store.webhook.recordSuccess({ topic: "dispatch", id: endpoint.id, at });
    return { ok: true, consumerId: endpoint.id, status: result.status, execution };
  }

  return deliveryFailure(store, delivery, row, { endpoint, result, config, logger, at });
}
