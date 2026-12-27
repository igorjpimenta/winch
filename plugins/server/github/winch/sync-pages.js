// sync-pages.js — the paged REST fetch behind syncRepo: cursor/backoff
// records, rate-limit backoff math, per-page response classification, row
// upsert + outcome accumulation. Extracted from sync.js for size; the public
// syncRepo surface and the outcome applier stay in sync.js.

import { HOST, markTokenInvalidated } from "./tokens.js";
import {
  API_BASE,
  githubRequest,
  normalizePullRequest,
  upsertPullRequestRow,
} from "./pr.js";
import { DEFAULT_MAX_PAGES, applyPrOutcome } from "./sync.js";

const NON_RATE_LIMIT_403_BACKOFF_MS = 60_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name) ?? null;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return Array.isArray(value) ? value[0] : value;
  }
  return null;
}

export function backoffMsFromHeaders(headers, now = Date.now()) {
  const retryAfter = headerValue(headers, "retry-after");
  if (retryAfter !== null && retryAfter !== undefined && String(retryAfter).trim() !== "") {
    const raw = String(retryAfter).trim();
    if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.max(0, Math.ceil(Number(raw) * 1000));
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  const reset = headerValue(headers, "x-ratelimit-reset");
  if (reset !== null && reset !== undefined && /^\d+$/.test(String(reset).trim())) {
    return Math.max(1000, Number(String(reset).trim()) * 1000 + 1000 - now);
  }
  return null;
}

export function maxPagesFrom(env, provided) {
  if (Number.isInteger(provided) && provided > 0) return provided;
  const raw = env?.WINCH_GITHUB_SYNC_MAX_PAGES;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isInteger(n) && n > 0) return n;
  }
  return DEFAULT_MAX_PAGES;
}

export function emptyOutcomes() {
  return {
    merged: 0,
    closed: 0,
    hitlClosed: 0,
    parentsClosed: 0,
    doneTasks: [],
    reopenedTasks: [],
    skipped: [],
  };
}

export function addOutcomes(target, delta) {
  target.merged += delta.merged;
  target.closed += delta.closed;
  target.hitlClosed += delta.hitlClosed;
  target.parentsClosed += delta.parentsClosed;
  target.doneTasks.push(...delta.doneTasks);
  target.reopenedTasks.push(...delta.reopenedTasks);
  target.skipped.push(...delta.skipped);
}

export function summary({
  host = HOST, owner, repo, scanned = 0, upserted = 0, outcomes = emptyOutcomes(),
  cursorUpdatedAt = null, lastSyncedAt = null, syncedAt = null,
  skipped = null, reason = null, error = null, backoffUntil = null, disabled = false,
} = {}) {
  return {
    host, owner, repo,
    scanned, upserted, outcomes,
    cursorUpdatedAt,
    lastSyncedAt,
    syncedAt,
    skipped,
    reason,
    error,
    disabled: Boolean(disabled),
    ...(backoffUntil !== null ? { backoffUntil } : {}),
  };
}

export function getCursor(store, { host, owner, repo }) {
  return store.db.prepare(
    "SELECT * FROM github_sync_cursors WHERE host=? AND owner=? AND repo=?"
  ).get(host, owner, repo) ?? null;
}

function recordError(store, { host, owner, repo }, { error = null, backoffUntil = null, at }) {
  store.db.prepare(`
    INSERT INTO github_sync_cursors(host, owner, repo, cursor_updated_at, last_synced_at, last_error, backoff_until)
    VALUES (?, ?, ?, NULL, NULL, ?, ?)
    ON CONFLICT(host, owner, repo) DO UPDATE SET
      last_error=excluded.last_error,
      backoff_until=excluded.backoff_until
  `).run(host, owner, repo, error, backoffUntil);
}

function recordSuccess(store, { host, owner, repo }, { cursorUpdatedAt, syncedAt }) {
  store.db.prepare(`
    INSERT INTO github_sync_cursors(host, owner, repo, cursor_updated_at, last_synced_at, last_error, backoff_until)
    VALUES (?, ?, ?, ?, ?, NULL, NULL)
    ON CONFLICT(host, owner, repo) DO UPDATE SET
      cursor_updated_at=excluded.cursor_updated_at,
      last_synced_at=excluded.last_synced_at,
      last_error=NULL,
      backoff_until=NULL
  `).run(host, owner, repo, cursorUpdatedAt, syncedAt);
}

export function unauthenticatedSummary(store, key, at) {
  const cur = getCursor(store, key);
  return summary({
    ...key, cursorUpdatedAt: cur?.cursor_updated_at ?? null,
    lastSyncedAt: cur?.last_synced_at ?? null, syncedAt: at,
    skipped: "disabled", reason: "unauthenticated", disabled: true,
  });
}

export function backoffSummary(key, cur, at) {
  if (cur?.backoff_until !== null && cur?.backoff_until !== undefined && cur.backoff_until > at) {
    return summary({
      ...key, cursorUpdatedAt: cur.cursor_updated_at ?? null,
      lastSyncedAt: cur.last_synced_at ?? null, syncedAt: at,
      skipped: "backoff", reason: "backoff", error: cur.last_error ?? null,
      backoffUntil: cur.backoff_until,
    });
  }
  return null;
}

function disabledAfterRefresh(s, refreshed) {
  const after = getCursor(s.store, s.key);
  return summary({
    ...s.key, cursorUpdatedAt: after?.cursor_updated_at ?? null,
    lastSyncedAt: after?.last_synced_at ?? null, syncedAt: s.stamp(),
    skipped: "disabled", reason: refreshed.reason ?? "token_rejected",
    error: refreshed.reason ?? "token rejected", disabled: true,
  });
}

function tokenRejectedSummary(s) {
  markTokenInvalidated(s.store, s.host, "token_rejected", s.stamp());
  const after = getCursor(s.store, s.key);
  return summary({
    ...s.key, cursorUpdatedAt: after?.cursor_updated_at ?? null,
    lastSyncedAt: after?.last_synced_at ?? null, syncedAt: s.stamp(),
    skipped: "token_rejected", reason: "token_rejected", error: "token rejected",
    disabled: true,
  });
}

function rateLimitSummary(s, response) {
  const remaining = headerValue(response.headers, "x-ratelimit-remaining");
  const retryAfter = headerValue(response.headers, "retry-after");
  const rateLimited = response.status === 429 || remaining === "0" || retryAfter !== null;
  const wait = backoffMsFromHeaders(response.headers, s.at) ??
    (response.status === 403 ? NON_RATE_LIMIT_403_BACKOFF_MS : DEFAULT_RATE_LIMIT_BACKOFF_MS);
  const backoffUntil = s.stamp() + wait;
  const errText = response.error || `HTTP ${response.status}`;
  recordError(s.store, s.key, { error: errText, backoffUntil, at: s.stamp() });
  return summary({
    ...s.key, cursorUpdatedAt: s.oldCursor, lastSyncedAt: s.cur?.last_synced_at ?? null,
    syncedAt: s.stamp(),
    skipped: rateLimited ? "rate_limited" : "forbidden",
    reason: rateLimited ? "rate_limited" : "forbidden",
    error: errText, backoffUntil,
  });
}

function httpErrorSummary(s, response) {
  const errText = response.error || `HTTP ${response.status}`;
  recordError(s.store, s.key, { error: errText, backoffUntil: s.cur?.backoff_until ?? null, at: s.stamp() });
  return summary({
    ...s.key, cursorUpdatedAt: s.oldCursor, lastSyncedAt: s.cur?.last_synced_at ?? null,
    syncedAt: s.stamp(), skipped: "error", reason: "http_error", error: errText,
  });
}

function invalidResponseSummary(s) {
  const errText = "GitHub returned a non-array PR page";
  recordError(s.store, s.key, { error: errText, backoffUntil: s.cur?.backoff_until ?? null, at: s.stamp() });
  return summary({
    ...s.key, cursorUpdatedAt: s.oldCursor, lastSyncedAt: s.cur?.last_synced_at ?? null,
    syncedAt: s.stamp(), skipped: "error", reason: "invalid_response", error: errText,
  });
}

function processPageRows(s, rows) {
  let hitOlder = false;
  for (const raw of rows) {
    const updatedRaw = Date.parse(raw?.updated_at ?? "");
    const updatedAt = Number.isFinite(updatedRaw) ? updatedRaw : null;
    if (s.overlapFloor !== null && s.overlapFloor !== undefined && updatedAt !== null && updatedAt < s.overlapFloor) {
      hitOlder = true;
      break;
    }
    const existing = s.store.db.prepare(
      "SELECT epic_id, task_id FROM github_pull_requests WHERE host=? AND owner=? AND repo=? AND number=?"
    ).get(s.host, s.owner, s.repo, Number(raw?.number)) ?? null;
    const record = normalizePullRequest(raw, {
      host: s.host, owner: s.owner, repo: s.repo, now: s.stamp(),
      epicId: existing?.epic_id ?? null, taskId: existing?.task_id ?? null,
    });
    upsertPullRequestRow(s.store, record);
    s.acc.scanned++;
    s.acc.upserted++;
    if (record.updated_at !== null) {
      s.acc.newestProcessed = s.acc.newestProcessed === null
        ? record.updated_at
        : Math.max(s.acc.newestProcessed, record.updated_at);
    }
    addOutcomes(s.outcomes, applyPrOutcome(s.store, record));
  }
  return { hitOlder };
}

async function syncOnePage(s, page) {
  const url = `${API_BASE}/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}/pulls` +
    `?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`;
  let response = await githubRequest({
    url, token: s.currentToken, fetchImpl: s.fetchImpl, timeoutMs: 30_000, version: s.version,
  });
  if (response.status === 401 && s.refreshAuth && !s.refreshedAuth) {
    s.refreshedAuth = true;
    const refreshed = await s.refreshAuth();
    if (refreshed?.disabled) return { summary: disabledAfterRefresh(s, refreshed) };
    if (refreshed?.connected && refreshed.token && refreshed.token !== s.currentToken) {
      s.currentToken = refreshed.token;
      return { retry: true };
    }
  }
  if (response.status === 401) return { summary: tokenRejectedSummary(s) };
  if (response.status === 429 || response.status === 403) return { summary: rateLimitSummary(s, response) };
  if (!response.ok) return { summary: httpErrorSummary(s, response) };
  const rows = Array.isArray(response.data) ? response.data : null;
  if (!rows) return { summary: invalidResponseSummary(s) };
  if (rows.length === 0) return { done: true };
  const pageResult = processPageRows(s, rows);
  if (pageResult.hitOlder || s.oldCursor === null || rows.length < 100) return { done: true };
  return { next: true };
}

export async function syncPages(s, pageLimit) {
  for (let page = 1; page <= pageLimit; page++) {
    const outcome = await syncOnePage(s, page);
    if (outcome.summary) return outcome.summary;
    if (outcome.retry) { page--; continue; }
    if (outcome.done) break;
  }
  return null;
}

export function finishSync(s) {
  let nextCursor = s.oldCursor;
  if (s.acc.newestProcessed !== null) {
    nextCursor = s.oldCursor === null ? s.acc.newestProcessed : Math.max(s.oldCursor, s.acc.newestProcessed);
  }
  const syncedAt = s.stamp();
  recordSuccess(s.store, s.key, { cursorUpdatedAt: nextCursor, syncedAt });
  const result = summary({
    ...s.key, scanned: s.acc.scanned, upserted: s.acc.upserted, outcomes: s.outcomes,
    cursorUpdatedAt: nextCursor, lastSyncedAt: syncedAt, syncedAt,
  });
  s.logger?.info?.(
    `winch: github sync ${s.host}/${s.owner}/${s.repo} scanned=${s.acc.scanned} upserted=${s.acc.upserted} ` +
    `merged=${s.outcomes.merged} closed=${s.outcomes.closed}`
  );
  return result;
}
