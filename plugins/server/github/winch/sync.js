// sync.js — REST closed-PR fetch with a per-repo updated cursor and the
// idempotent merge/close outcome applier. Explicit sync and the background
// poller share this core; neither ever tags, closes an epic for a release, or
// writes release events.

import { depsResolved, hitlParents, isHitlChild, openHitlChildren } from "./core.js";
import { HOST } from "./tokens.js";
import { parseGitHubRepo } from "./pr.js";
import { VERSION } from "./version.js";
import {
  addOutcomes,
  backoffSummary,
  emptyOutcomes,
  finishSync,
  getCursor,
  maxPagesFrom,
  syncPages,
  unauthenticatedSummary,
} from "./sync-pages.js";

export { backoffMsFromHeaders, emptyOutcomes } from "./sync-pages.js";

export const OVERLAP_MS = 60_000;
export const DEFAULT_MAX_PAGES = 10;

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
    applyMergedOutcome({ store, prRow, task, out });
    return out;
  }
  if (state === "CLOSED") {
    applyClosedOutcome({ store, prRow, task, out });
    return out;
  }
  if (state === "OPEN") out.skipped.push(`pr#${prRow.number}:OPEN`);
  else out.skipped.push(`pr#${prRow.number}:${state || "unknown"}`);
  return out;
}

function applyMergedOutcome({ store, prRow, task, out }) {
  const merged = closeMergedTask({ store, prRow, task, out });
  if (!merged.needsWork) return;
  closeResolvedParents({ store, prRow, children: merged.children, parents: merged.parents, out });
  out.merged++;
}

function closeMergedTask({ store, prRow, task, out }) {
  const children = openHitlChildren(store, task.id);
  const parents = isHitlChild(task) ? hitlParents(store, task.id) : [];
  const needsWork = task.status !== "done" || children.length > 0;
  if (!needsWork) return { children, parents, needsWork: false };
  const displaced = task.status === "in_progress" && task.assignee_agent
    ? ` (displaced ${task.assignee_agent})`
    : "";
  attachAndCloseChildren({ store, prRow, task, children, out });
  if (task.status !== "done") {
    store.task.update(task.id, {
      status: "done",
      result_summary: `merged via PR #${prRow.number}: ${prRow.title ?? ""}`,
      actor: "merge-detector",
      note: `merged: PR #${prRow.number}${displaced}`,
    });
    out.doneTasks.push(task.id);
  }
  return { children, parents, needsWork: true };
}

function attachAndCloseChildren({ store, prRow, task, children, out }) {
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
}

function closeResolvedParents({ store, prRow, children, parents, out }) {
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
}

function applyClosedOutcome({ store, prRow, task, out }) {
  if (!task) return;
  const reopenable = task.status === "in_progress" || task.status === "review" ||
    (task.status === "blocked" && task.gate_type);
  if (!reopenable) return;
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
  version = VERSION,
  refreshAuth = null,
} = {}) {
  const key = { host, owner, repo };
  const at = now();
  if (!token) return unauthenticatedSummary(store, key, at);
  const cur = getCursor(store, key);
  const backoff = backoffSummary(key, cur, at);
  if (backoff) return backoff;
  const oldCursor = cur?.cursor_updated_at ?? null;
  const overlapFloor = oldCursor !== null && oldCursor !== undefined ? oldCursor - OVERLAP_MS : null;
  const session = {
    store, key, cur, oldCursor, overlapFloor, host, owner, repo, env, fetchImpl,
    now, version, refreshAuth, at, logger, outcomes: emptyOutcomes(),
    acc: { scanned: 0, upserted: 0, newestProcessed: null },
    currentToken: token, refreshedAuth: false, stamp: () => now(),
  };
  return (await syncPages(session, maxPagesFrom(env, maxPages))) ?? finishSync(session);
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
