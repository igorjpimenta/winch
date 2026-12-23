export function truncate(value, width) {
  const text = value == null ? "" : String(value);
  if (width == null || width < 1) return text;
  if (text.length <= width) return text;
  if (width === 1) return "…";
  return `${text.slice(0, width - 1)}…`;
}

export function truncateStart(value, width) {
  const text = value == null ? "" : String(value);
  if (width == null || width < 1 || text.length <= width) return text;
  if (width === 1) return "…";
  return `…${text.slice(text.length - (width - 1))}`;
}

export function formatAge(timestamp, now = Date.now()) {
  if (timestamp == null || !Number.isFinite(Number(timestamp))) return "—";
  const ms = Math.max(0, now - Number(timestamp));
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

export function formatDuration(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return "—";
  const total = Math.max(0, Number(ms));
  const seconds = Math.floor(total / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m ${String(remSeconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 24) return `${hours}h ${String(remMinutes).padStart(2, "0")}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

export function formatCountdown(expiresAt, now = Date.now()) {
  if (expiresAt == null || !Number.isFinite(Number(expiresAt))) return "—";
  const ms = Number(expiresAt) - now;
  if (ms <= 0) return `expired ${formatDuration(-ms)}`;
  return formatDuration(ms);
}

export function formatClock(timestamp) {
  if (timestamp == null || !Number.isFinite(Number(timestamp))) return "—";
  const d = new Date(Number(timestamp));
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  const s = String(d.getSeconds()).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

export function formatTokens(value) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return "0";
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

export function formatCost(value) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return "$0.00";
  if (n >= 100) return `$${n.toFixed(1)}`;
  return `$${n.toFixed(2)}`;
}

export function formatPair(harness, agent) {
  if (!harness && !agent) return "—";
  if (!agent) return String(harness);
  if (!harness) return String(agent);
  return `${agent}@${harness}`;
}

export function formatList(items, limit = 3) {
  const arr = (items ?? []).filter(Boolean);
  if (!arr.length) return "—";
  const head = arr.slice(0, limit).join(", ");
  return arr.length > limit ? `${head} +${arr.length - limit}` : head;
}

export function statusGlyph(status) {
  if (status === "done" || status === "delivered" || status === "active" || status === "accepted") return "●";
  if (status === "cancelled" || status === "disabled" || status === "dead" || status === "expired") return "×";
  if (status === "suspect" || status === "delivering" || status === "in_progress" || status === "running" || status === "gated" || status === "claimed" || status === "offered") return "◐";
  if (status === "pending" || status === "queued" || status === "ready") return "○";
  if (status === "blocked") return "▪";
  if (status === "backlog") return "·";
  return "·";
}

export function statusColor(status) {
  if (["done", "delivered", "active", "accepted"].includes(status)) return themeColor("ok");
  if (["suspect", "delivering", "blocked", "gated", "expired", "dead", "pending", "queued", "offered", "in_progress", "running", "claimed"].includes(status)) return themeColor("warn");
  if (["cancelled", "disabled"].includes(status)) return themeColor("dim");
  return themeColor("muted");
}

import { theme } from "./theme.ts";
function themeColor(name) {
  return theme[name] ?? theme.text;
}

export function stringWidth(value) {
  return String(value ?? "").length;
}
