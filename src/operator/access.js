import crypto from "node:crypto";
import { localRequest } from "../local-guard.js";
import { isUsableLayer } from "../identity/index.js";
import { operatorError } from "./errors.js";

export function rawHeaderValues(req, name) {
  const wanted = name.toLowerCase();
  const out = [];
  const raw = req.rawHeaders ?? [];
  for (let i = 0; i < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === wanted) out.push(String(raw[i + 1]));
  }
  if (out.length === 0 && raw.length === 0) {
    const value = req.headers?.[wanted];
    if (Array.isArray(value)) out.push(...value.map(String));
    else if (value !== undefined) out.push(String(value));
  }
  return out;
}

function tokenDigest(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest();
}

function cleanLayer(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/[\x00-\x1f\x7f,]/.test(trimmed)) return null;
  if (trimmed === "human" || trimmed === "human_in_the_loop") return null;
  return trimmed;
}

export function checkOperatorAccess(req, { env = process.env, boundHost } = {}) {
  if (!localRequest(req, boundHost)) {
    throw operatorError(403, "forbidden", "forbidden: non-local Host/Origin");
  }
  const token = String(env.WINCH_OPERATOR_TOKEN ?? "").trim();
  if (!token) {
    throw operatorError(503, "operator_disabled", "operator routes are disabled: WINCH_OPERATOR_TOKEN is not set");
  }
  const authValues = rawHeaderValues(req, "authorization");
  if (authValues.length !== 1) {
    throw operatorError(401, "unauthorized", "unauthorized: bad or missing operator bearer");
  }
  const match = /^Bearer ([^\s]+)$/.exec(authValues[0].trim());
  if (!match) {
    throw operatorError(401, "unauthorized", "unauthorized: bad or missing operator bearer");
  }
  const expected = tokenDigest(token);
  const supplied = tokenDigest(match[1]);
  if (!crypto.timingSafeEqual(expected, supplied)) {
    throw operatorError(401, "unauthorized", "unauthorized: bad or missing operator bearer");
  }
  const agents = rawHeaderValues(req, "x-winch-operator-agent");
  const sessions = rawHeaderValues(req, "x-winch-operator-session");
  if (agents.length !== 1 || sessions.length !== 1) {
    throw operatorError(400, "invalid_identity", "missing, duplicate, or malformed operator identity headers");
  }
  const agent = cleanLayer(agents[0]);
  const session = cleanLayer(sessions[0]);
  if (!agent || !session || !isUsableLayer("agent", agent) || !isUsableLayer("session", session)) {
    throw operatorError(400, "invalid_identity", "invalid operator agent or session header");
  }
  return {
    agent,
    session,
    actor: `winch-tui:${agent}`,
    harness: "winch-tui",
  };
}
