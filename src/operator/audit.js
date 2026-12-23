import fs from "node:fs";
import path from "node:path";

const SECRET_KEY = /authorization|bearer|token|secret|password|passwd|cookie|credential|api[-_]?key|access[-_]?key|private[-_]?key/i;

export function resolveAuditPath(store, env = process.env) {
  const override = typeof env.WINCH_OPERATOR_AUDIT_LOG === "string"
    ? env.WINCH_OPERATOR_AUDIT_LOG.trim()
    : "";
  if (override) return override;
  return path.join(path.dirname(store.dbPath), "operator-audit.jsonl");
}

function stripUrlCredentials(value) {
  return value.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1");
}

export function stripSecrets(value) {
  if (typeof value === "string") return stripUrlCredentials(value);
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripSecrets);
  const out = {};
  for (const [key, sub] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) continue;
    out[key] = stripSecrets(sub);
  }
  return out;
}

export function appendAuditRecord({ store, record, env = process.env }) {
  const file = resolveAuditPath(store, env);
  const line = JSON.stringify(stripSecrets(record));
  fs.appendFileSync(file, `${line}\n`, { encoding: "utf8" });
  return file;
}

export function buildAuditRecord({
  requestId,
  phase,
  actor = null,
  agent = null,
  session = null,
  action,
  target = null,
  args = null,
  status = null,
  code = null,
  durationMs = null,
  summary = null,
  at = Date.now(),
}) {
  return {
    at,
    requestId,
    phase,
    actor,
    agent,
    session,
    action,
    target,
    args: stripSecrets(args),
    status,
    code,
    durationMs,
    summary: summary == null ? null : stripSecrets(summary),
  };
}
