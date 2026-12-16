// routes/hitl.js — authenticated HTTP bridge for adapter permission/poll
// waits, with server shutdown aborting in-flight long polls.

import { decisionForRequest, denyDecision, waitForHitlDecision } from "../../tools/hitl-wait.js";
import { sendJson, readJson } from "../http.js";

export function createHitlRoutes({ store, cfg, logger, unauthorized }) {
  const activeWaits = new Set();
  return {
    async handle(req, res, url) {
      if (req.method === "POST" && url.pathname === "/hitl/open") {
        if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
        const body = await readJson(req, res);
        if (body === undefined) return true;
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
            sendJson(res, 200, {
              ok: true,
              id: null,
              immediate: true,
              decision: denyDecision(opened.message ?? "claim or accept the wake before requesting tools", false),
            });
            return true;
          }
          if (opened.immediate || opened.request.consumed_at != null) {
            sendJson(res, 200, {
              ok: true,
              id: opened.request.id,
              immediate: true,
              decision: decisionForRequest(opened.request),
            });
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            id: opened.request.id,
            immediate: false,
            existing: opened.existing === true,
            takenOver: opened.takenOver === true,
          });
        } catch (err) {
          sendJson(res, err?.code === "conflict" ? 409 : 400, { ok: false, error: String(err?.message ?? err) });
        }
        return true;
      }
      if (req.method === "POST" && url.pathname === "/hitl/wait") {
        if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
        const body = await readJson(req, res);
        if (body === undefined) return true;
        const id = typeof body.id === "string" ? body.id.trim() : "";
        if (!id) { sendJson(res, 400, { error: "hitl wait requires id" }); return true; }
        const controller = new AbortController();
        activeWaits.add(controller);
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.on("close", onClose);
        try {
          const decision = await waitForHitlDecision({ store, id, cfg, logger, signal: controller.signal });
          if (controller.signal.aborted) {
            if (!res.writableEnded && !res.destroyed) sendJson(res, 503, { error: "hitl wait aborted" });
            return true;
          }
          sendJson(res, 200, { ok: true, decision });
        } catch (err) {
          sendJson(res, 500, { error: String(err?.message ?? err) });
        } finally {
          activeWaits.delete(controller);
          res.off("close", onClose);
        }
        return true;
      }
      if (req.method === "POST" && url.pathname === "/hitl/cancel") {
        if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
        const body = await readJson(req, res);
        if (body === undefined) return true;
        const id = typeof body.id === "string" ? body.id.trim() : "";
        if (!id) { sendJson(res, 400, { error: "hitl cancel requires id" }); return true; }
        const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
        const row = store.hitl.cancel({ id, note, decidedBy: "system" });
        sendJson(res, 200, { ok: true, cancelled: Boolean(row), status: row?.status ?? store.hitl.get(id)?.status ?? null });
        return true;
      }
      return false;
    },
    abortAll() {
      for (const controller of activeWaits) controller.abort();
    },
  };
}
