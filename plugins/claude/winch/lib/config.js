// config.js — plugin option / environment resolution shared by the mod and
// the Node sidecar. Pure: no Node globals, so the hooks module can import it.

export const DEFAULT_HARNESS = "claude";
export const DEFAULT_DISPATCH_URL = "http://127.0.0.1:38293";

function str(v) {
  return typeof v === "string" ? v.trim() : "";
}

function trimBase(url) {
  return String(url).replace(/\/+$/, "");
}

function portValue(v) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null;
}

export function resolvePluginConfig({ options = {}, env = {}, hostname = null } = {}) {
  const harness = str(env.WINCH_HARNESS) || str(options.harness) || DEFAULT_HARNESS;
  const consumerId = str(env.WINCH_CONSUMER_ID)
    || str(options.consumer_id) || str(options.consumerId)
    || (hostname ? `${harness}:${hostname}` : null);
  const executorId = str(env.WINCH_EXECUTOR_ID)
    || str(options.executor_id) || str(options.executorId)
    || null;
  const dispatchUrl = trimBase(
    str(env.WINCH_DISPATCH_URL) || str(options.dispatch_url) || str(options.dispatchUrl) || DEFAULT_DISPATCH_URL
  );
  const rawPort = str(env.WINCH_CLAUDE_SIDECAR_PORT) !== ""
    ? env.WINCH_CLAUDE_SIDECAR_PORT
    : (options.sidecar_port ?? options.sidecarPort ?? 0);
  const sidecarPort = portValue(rawPort) ?? 0;
  const dispatchEnabled = String(env.WINCH_DISPATCH_ENABLED ?? "") !== "0"
    && options.dispatch_enabled !== false
    && options.dispatchEnabled !== false;
  return { harness, consumerId, executorId, dispatchUrl, sidecarPort, dispatchEnabled };
}

export function dispatchAuthHeaders(token) {
  const headers = { "content-type": "application/json" };
  const value = str(token);
  if (value) headers.authorization = `Bearer ${value}`;
  return headers;
}

export function sidecarEnvOverlay(cfg, env = {}) {
  const out = {
    WINCH_HARNESS: cfg.harness,
    WINCH_DISPATCH_URL: cfg.dispatchUrl,
    WINCH_CLAUDE_SIDECAR_PORT: String(cfg.sidecarPort),
  };
  if (cfg.consumerId) out.WINCH_CONSUMER_ID = cfg.consumerId;
  if (cfg.executorId) out.WINCH_EXECUTOR_ID = cfg.executorId;
  const bearer = str(env.WINCH_WEBHOOK_BEARER);
  if (bearer) out.WINCH_WEBHOOK_BEARER = bearer;
  const token = str(env.WINCH_DISPATCH_TOKEN);
  if (token) out.WINCH_DISPATCH_TOKEN = token;
  const stateDir = str(env.WINCH_CLAUDE_STATE_DIR);
  if (stateDir) out.WINCH_CLAUDE_STATE_DIR = stateDir;
  const claudeBin = str(env.WINCH_CLAUDE_BIN);
  if (claudeBin) out.WINCH_CLAUDE_BIN = claudeBin;
  const winchBin = str(env.WINCH_BIN);
  if (winchBin) out.WINCH_BIN = winchBin;
  return out;
}
