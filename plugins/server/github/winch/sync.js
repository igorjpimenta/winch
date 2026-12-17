// sync.js — REST closed-PR fetch with a per-repo updated cursor and the
// idempotent merge/close outcome applier. Explicit sync and the background
// poller share this core; neither ever tags, closes an epic for a release, or
// writes release events.

import { depsResolved, hitlParents, isHitlChild, openHitlChildren } from "./core.js";
import { HOST, markTokenInvalidated } from "./tokens.js";
import {
  API_BASE,
  githubRequest,
  normalizePullRequest,
  parseGitHubRepo,
  upsertPullRequestRow,
} from "./pr.js";
import { PLUGIN_VERSION } from "./migrations.js";

export const OVERLAP_MS = 60_000;
export const DEFAULT_MAX_PAGES = 10;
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

function maxPagesFrom(env, provided) {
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

function addOutcomes(target, delta) {
  target.merged += delta.merged;
  target.closed += delta.closed;
  target.hitlClosed += delta.hitlClosed;
  target.parentsClosed += delta.parentsClosed;
  target.doneTasks.push(...delta.doneTasks);
  target.reopenedTasks.push(...delta.reopenedTasks);
  target.skipped.push(...delta.skipped);
}

export function applyPrOutcome(store, prRow) {
  const out = emptyOutcomes();
  const epicId = prRow.epic_id ?? null;
  const taskId = prRow.task_id ?? null;
  if (!epicId && !taskId) return out;
  const task = taskId ? store.task.get(taskId) : null;
  const epic = epicId ? store.epic.get(epicId) : null;
  if (epic && task && task.epic_id !== epic.id) {
    out.skipped.push(`pr#${prRow.number}:task-epic-mismatch`);
    return out;
  }
  const state = String(prRow.state ?? "").toUpperCase();
  if (state === "MERGED") {
    if (!task) return out;
    const children = openHitlChildren(store, task.id);
    const parents = isHitlChild(task) ? hitlParents(store, task.id) : [];
    const needsWork = task.status !== "done" || children.length > 0;
    if (!needsWork) return out;
    const displaced = task.status === "in_progress" && task.assignee_agent
      ? ` (displaced ${task.assignee_agent})`
      : "";
    const label = prRow.title ?? "";
    const attachTarget = children[0]?.id ?? task.id;
    if (prRow.url) {
      store.artifact.add({
        itemId: attachTarget,
        kind: "pr",
        uri: prRow.url,
        label: `PR #${prRow.number}`,
      });
    }
    for (const child of children) {
      if (child.status === "done" || child.status === "cancelled") continue;
      store.task.update(child.id, {
        status: "done",
        result_summary: `merged via PR #${prRow.number}: ${label}`,
        actor: "merge-detector",
        note: `merged: PR #${prRow.number}`,
      });
      out.doneTasks.push(child.id);
      out.hitlClosed++;
    }
    if (task.status !== "done") {
      store.task.update(task.id, {
        status: "done",
        result_summary: `merged via PR #${prRow.number}: ${label}`,
        actor: "merge-detector",
        note: `merged: PR #${prRow.number}${displaced}`,
      });
      out.doneTasks.push(task.id);
    }
    store.task.resumeDependencyWaits();
    const waiting = new Map();
    for (const parent of parents) waiting.set(parent.id, parent);
    for (const child of children) {
      for (const parent of hitlParents(store, child.id)) waiting.set(parent.parent_id ?? parent.id, parent);
    }
    for (const parent of waiting.values()) {
      const cur = store.task.get(parent.id);
      if (!cur || cur.status === "done" || cur.status === "cancelled" || cur.status === "in_progress") continue;
      if (!depsResolved(store, cur.id)) continue;
      store.task.update(cur.id, {
        status: "done",
        result_summary: `closed via HITL child (PR #${prRow.number})`,
        actor: "merge-detector",
        note: `closed via HITL child: PR #${prRow.number}`,
      });
      out.doneTasks.push(cur.id);
      out.parentsClosed++;
      store.task.resumeDependencyWaits();
    }
    out.merged++;
    return out;
  }
  if (state === "CLOSED") {
    if (!task) return out;
    const reopenable = task.status === "in_progress" || task.status === "review" ||
      (task.status === "blocked" && task.gate_type);
    if (!reopenable) return out;
    const dissolved = task.status === "blocked" && task.gate_type;
    store.task.update(task.id, {
      status: task.assignee_agent ? "ready" : "backlog",
      actor: "merge-detector",
      note: dissolved
        ? `gate dissolved: closed unmerged PR #${prRow.number}`
        : `closed unmerged: PR #${prRow.number}`,
    });
    out.reopenedTasks.push(task.id);
    out.closed++;
    return out;
  }
  if (state === "OPEN") out.skipped.push(`pr#${prRow.number}:OPEN`);
  else out.skipped.push(`pr#${prRow.number}:${state || "unknown"}`);
  return out;
}

function getCursor(store, { host, owner, repo }) {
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

function summary({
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

export async function syncRepo({
  store,
  host = HOST,
  owner,
  repo,
  token,
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  maxPages = null,
  logger,
  version = PLUGIN_VERSION,
  refreshAuth = null,
} = {}) {
  const key = { host, owner, repo };
  const at = now();
  if (!token) {
    const cur = getCursor(store, key);
    return summary({
      ...key, cursorUpdatedAt: cur?.cursor_updated_at ?? null,
      lastSyncedAt: cur?.last_synced_at ?? null, syncedAt: at,
      skipped: "disabled", reason: "unauthenticated", disabled: true,
    });
  }
  const cur = getCursor(store, key);
  if (cur?.backoff_until != null && cur.backoff_until > at) {
    return summary({
      ...key, cursorUpdatedAt: cur.cursor_updated_at ?? null,
      lastSyncedAt: cur.last_synced_at ?? null, syncedAt: at,
      skipped: "backoff", reason: "backoff", error: cur.last_error ?? null,
      backoffUntil: cur.backoff_until,
    });
  }
  const oldCursor = cur?.cursor_updated_at ?? null;
  const overlapFloor = oldCursor != null ? oldCursor - OVERLAP_MS : null;
  const pageLimit = maxPagesFrom(env, maxPages);
  const outcomes = emptyOutcomes();
  let scanned = 0;
  let upserted = 0;
  let newestProcessed = null;
  let page = 1;
  let currentToken = token;
  let refreshedAuth = false;
  const stamp = () => now();

  while (page <= pageLimit) {
    const url = `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls` +
      `?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`;
    let response = await githubRequest({
      url, token: currentToken, fetchImpl, timeoutMs: 30_000, version,
    });
    if (response.status === 401 && refreshAuth && !refreshedAuth) {
      refreshedAuth = true;
      const refreshed = await refreshAuth();
      if (refreshed?.disabled) {
        const after = getCursor(store, key);
        return summary({
          ...key, cursorUpdatedAt: after?.cursor_updated_at ?? null,
          lastSyncedAt: after?.last_synced_at ?? null, syncedAt: stamp(),
          skipped: "disabled", reason: refreshed.reason ?? "token_rejected",
          error: refreshed.reason ?? "token rejected", disabled: true,
        });
      }
      if (refreshed?.connected && refreshed.token && refreshed.token !== currentToken) {
        currentToken = refreshed.token;
        continue;
      }
    }
    if (response.status === 401) {
      markTokenInvalidated(store, host, "token_rejected", stamp());
      const after = getCursor(store, key);
      return summary({
        ...key, cursorUpdatedAt: after?.cursor_updated_at ?? null,
        lastSyncedAt: after?.last_synced_at ?? null, syncedAt: stamp(),
        skipped: "token_rejected", reason: "token_rejected", error: "token rejected",
        disabled: true,
      });
    }
    if (response.status === 429 || response.status === 403) {
      const remaining = headerValue(response.headers, "x-ratelimit-remaining");
      const retryAfter = headerValue(response.headers, "retry-after");
      const rateLimited = response.status === 429 || remaining === "0" || retryAfter !== null;
      const wait = backoffMsFromHeaders(response.headers, at) ??
        (response.status === 403 ? NON_RATE_LIMIT_403_BACKOFF_MS : DEFAULT_RATE_LIMIT_BACKOFF_MS);
      const backoffUntil = stamp() + wait;
      const errText = response.error || `HTTP ${response.status}`;
      recordError(store, key, { error: errText, backoffUntil, at: stamp() });
      return summary({
        ...key, cursorUpdatedAt: oldCursor, lastSyncedAt: cur?.last_synced_at ?? null,
        syncedAt: stamp(),
        skipped: rateLimited ? "rate_limited" : "forbidden",
        reason: rateLimited ? "rate_limited" : "forbidden",
        error: errText, backoffUntil,
      });
    }
    if (!response.ok) {
      const errText = response.error || `HTTP ${response.status}`;
      recordError(store, key, { error: errText, backoffUntil: cur?.backoff_until ?? null, at: stamp() });
      return summary({
        ...key, cursorUpdatedAt: oldCursor, lastSyncedAt: cur?.last_synced_at ?? null,
        syncedAt: stamp(), skipped: "error", reason: "http_error", error: errText,
      });
    }
    const rows = Array.isArray(response.data) ? response.data : null;
    if (!rows) {
      const errText = "GitHub returned a non-array PR page";
      recordError(store, key, { error: errText, backoffUntil: cur?.backoff_until ?? null, at: stamp() });
      return summary({
        ...key, cursorUpdatedAt: oldCursor, lastSyncedAt: cur?.last_synced_at ?? null,
        syncedAt: stamp(), skipped: "error", reason: "invalid_response", error: errText,
      });
    }
    if (rows.length === 0) break;
    let hitOlder = false;
    for (const raw of rows) {
      const updatedRaw = Date.parse(raw?.updated_at ?? "");
      const updatedAt = Number.isFinite(updatedRaw) ? updatedRaw : null;
      if (overlapFloor != null && updatedAt !== null && updatedAt < overlapFloor) {
        hitOlder = true;
        break;
      }
      const existing = store.db.prepare(
        "SELECT epic_id, task_id FROM github_pull_requests WHERE host=? AND owner=? AND repo=? AND number=?"
      ).get(host, owner, repo, Number(raw?.number)) ?? null;
      const record = normalizePullRequest(raw, {
        host,
        owner,
        repo,
        now: stamp(),
        epicId: existing?.epic_id ?? null,
        taskId: existing?.task_id ?? null,
      });
      upsertPullRequestRow(store, record);
      scanned++;
      upserted++;
      if (record.updated_at !== null) {
        newestProcessed = newestProcessed === null
          ? record.updated_at
          : Math.max(newestProcessed, record.updated_at);
      }
      const delta = applyPrOutcome(store, record);
      addOutcomes(outcomes, delta);
    }
    if (hitOlder) break;
    if (oldCursor === null) break;
    if (rows.length < 100) break;
    page++;
  }

  let nextCursor = oldCursor;
  if (newestProcessed !== null) {
    nextCursor = oldCursor === null ? newestProcessed : Math.max(oldCursor, newestProcessed);
  }
  const syncedAt = stamp();
  recordSuccess(store, key, { cursorUpdatedAt: nextCursor, syncedAt });
  const result = summary({
    ...key, scanned, upserted, outcomes,
    cursorUpdatedAt: nextCursor, lastSyncedAt: syncedAt, syncedAt,
  });
  logger?.info?.(
    `winch: github sync ${host}/${owner}/${repo} scanned=${scanned} upserted=${upserted} ` +
    `merged=${outcomes.merged} closed=${outcomes.closed}`
  );
  return result;
}

export function listGitHubRepos(store) {
  const rows = store.db.prepare("SELECT id FROM repos ORDER BY id ASC").all();
  const out = [];
  for (const row of rows) {
    const parsed = parseGitHubRepo(row.id);
    if (parsed) out.push({ ...parsed, key: row.id });
  }
  return out;
}
