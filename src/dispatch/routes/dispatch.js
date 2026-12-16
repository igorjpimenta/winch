// routes/dispatch.js — executor registration, settle notifications, recovery,
// and session rebind endpoints.

import { recover } from "../core.js";
import { ensureWorkspace } from "../../capabilities/workspace/index.js";
import { StaleRegistrationError } from "../../store/webhook.js";
import { sendJson, readJson } from "../http.js";

// A directory failure withholds the row and resets its delivery mark, so the
// pump retries instead of handing out a wake with nothing behind it.
function prepareRecoverRows(store, result, { consumerId, at, logger }) {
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

export function createDispatchRoutes({ store, cfg, consumerTtlMs, unauthorized, pump, logger }) {
  return {
    async handle(req, res, url) {
      if (req.method === "POST" && url.pathname === "/dispatch/register") {
        if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
        const body = await readJson(req, res);
        if (body === undefined) return true;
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
          sendJson(res, 201, {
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
            sendJson(res, 409, { error: String(err.message ?? err), code: "stale_instance", current });
          } else {
            sendJson(res, 400, { error: String(err?.message ?? err) });
          }
        }
        return true;
      }
      if (req.method === "POST" && url.pathname === "/dispatch/notify") {
        if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
        const body = await readJson(req, res);
        if (body === undefined) return true;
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
        sendJson(res, 202, { ok: true });
        void pump();
        return true;
      }
      if (req.method === "POST" && url.pathname === "/dispatch/recover") {
        if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
        const body = await readJson(req, res);
        if (body === undefined) return true;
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
          sendJson(res, 200, prepareRecoverRows(store, result, { consumerId, at, logger }));
        } catch (err) {
          sendJson(res, 400, { error: String(err?.message ?? err) });
        }
        return true;
      }
      if (req.method === "POST" && url.pathname === "/dispatch/rebind") {
        if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
        const body = await readJson(req, res);
        if (body === undefined) return true;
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
          sendJson(res, 200, {
            ok: true,
            sessionId: result.sessionId,
            harness: result.harness,
            agentId: result.agentId,
            externalSessionId: result.externalSessionId,
            isCurrent: result.isCurrent,
          });
        } catch (err) {
          sendJson(res, err?.code === "conflict" ? 409 : err?.code === "not_found" ? 404 : 400, { error: String(err?.message ?? err) });
        }
        return true;
      }
      return false;
    },
  };
}
