// routes/usage.js — usage ingestion for harnesses that report over HTTP.

import { sendJson, readJson } from "../http.js";

const USAGE_NUM = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Canonical usage shape from the harness. Accepts snake_case aliases so a
// plugin need not match our field names exactly. Returns null when nothing
// numeric/identifiable is present, so the endpoint rejects empty payloads.
function normalizeUsage(raw) {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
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

export function createUsageRoutes({ store, unauthorized }) {
  return {
    async handle(req, res, url) {
      if (req.method !== "POST" || url.pathname !== "/usage") return false;
      if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
      const body = await readJson(req, res);
      if (body === undefined) return true;
      try {
        const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
        if (!sessionKey) throw new Error("usage requires sessionKey");
        const usage = normalizeUsage(body.usage);
        if (!usage) throw new Error("usage requires a non-empty usage object");
        const sess = store.session.resolveKey(sessionKey);
        if (!sess) { sendJson(res, 404, { error: `no session: ${sessionKey}` }); return true; }
        const live = store.db.prepare(
          "SELECT id FROM attempts WHERE item_id=? AND ended_at IS NULL ORDER BY attempt_no DESC LIMIT 1"
        ).get(sess.itemId);
        const turnRef = typeof body.turnRef === "string" && body.turnRef.trim() !== "" ? body.turnRef.trim() : null;
        const id = store.usage.record({
          harness: sess.harness,
          agent: sess.agentId,
          session: sess.externalSessionId,
          itemId: sess.itemId,
          sessionId: sess.sessionId,
          attemptId: live?.id ?? null,
          usage,
          source: "api",
          turnRef,
        });
        sendJson(res, 201, { ok: true, id, itemId: sess.itemId, duplicate: id === null });
      } catch (err) {
        sendJson(res, 400, { error: String(err?.message ?? err) });
      }
      return true;
    },
  };
}
