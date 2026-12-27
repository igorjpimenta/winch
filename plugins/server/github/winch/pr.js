// pr.js — GitHub REST PR lookup/create/update, PR body validation, and PR
// row persistence. Winch links PR rows to tasks in its own database; PR
// bodies stay user prose. Token material rides only in the Authorization
// header of API requests and is redacted from any echoed error text.

import { HOST, markTokenInvalidated } from "./tokens.js";
import { redact } from "./oauth.js";
import { VERSION } from "./version.js";
import { parseJsonOrNull } from "./oauth-http.js";
import {
  applyExisting,
  assertOpenPrTarget,
  assertRemoteBranch,
  createPullRequest,
  fetchOpenPrs,
  makeAuthRequest,
  openPrResult,
  persistPullRequest,
} from "./pr-open.js";

export const API_BASE = "https://api.github.com";
export const RESERVED_MARKER_LINE = /^\s*(?:Backlog(?:-Task)?|Release):/im;

export function parseGitHubRepo(key) {
  const match = /^github\.com\/([^/\s]+)\/([^/\s]+)$/.exec(String(key ?? ""));
  if (!match) return null;
  return { host: HOST, owner: match[1], repo: match[2] };
}

export function repoKey({ host = HOST, owner, repo }) {
  return `${host}/${owner}/${repo}`;
}

export function prStateFromApi(row) {
  if (row?.merged_at) return "MERGED";
  const raw = String(row?.state ?? "").toLowerCase();
  if (raw === "merged") return "MERGED";
  if (raw === "closed") return "CLOSED";
  return "OPEN";
}

export function renderBody(prose) {
  return String(prose ?? "").replace(/\s+$/, "");
}

export function validatePrArgs(args = {}) {
  for (const key of ["title", "body", "base"]) {
    if (args[key] !== undefined && typeof args[key] !== "string") {
      throw new Error(`pr_open: ${key} must be a string`);
    }
  }
  if (args.base !== undefined && args.base.trim() === "") {
    throw new Error("pr_open: base must be non-empty");
  }
  if (typeof args.body === "string" && args.body.trim() === "") {
    throw new Error("pr_open: body must be non-empty");
  }
  if (typeof args.body === "string" && RESERVED_MARKER_LINE.test(args.body)) {
    throw new Error("pr_open: body must not contain reserved Backlog:/Backlog-Task:/Release: marker lines");
  }
}

function githubHeaders({ token, version, hasBody }) {
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": `winch-github/${version}`,
  };
  if (hasBody) headers["content-type"] = "application/json";
  return headers;
}

async function sendGitHubRequest({ fetchImpl, url, method, headers, body, timeoutMs }) {
  try {
    const res = await fetchImpl(url, {
      method,
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { res, text: await res.text() };
  } catch (err) {
    return { error: err };
  }
}

function networkFailure(token, err) {
  return {
    ok: false,
    status: 0,
    headers: null,
    data: null,
    text: "",
    error: `network error: ${redact(err?.message ?? err, [token])}`,
  };
}

export async function githubRequest({
  method = "GET",
  url,
  token,
  fetchImpl = fetch,
  body = null,
  timeoutMs = 15_000,
  version = VERSION,
} = {}) {
  const headers = githubHeaders({ token, version, hasBody: body !== null });
  const sent = await sendGitHubRequest({ fetchImpl, url, method, headers, body, timeoutMs });
  if (sent.error) return networkFailure(token, sent.error);
  const data = parseJsonOrNull(sent.text);
  return {
    ok: sent.res.ok,
    status: sent.res.status,
    headers: sent.res.headers,
    data,
    text: redact(sent.text, [token]),
    error: sent.res.ok ? null : `HTTP ${sent.res.status}${data?.message ? `: ${redact(data.message, [token])}` : ""}`,
  };
}

export function apiErrorMessage(response, fallback) {
  if (response?.error) return response.error;
  if (response?.data?.message) return redact(response.data.message);
  return fallback;
}

export function markRejected(store, now) {
  markTokenInvalidated(store, HOST, "token_rejected", now);
  const err = new Error("plugin disabled: token_rejected");
  err.code = "plugin_disabled";
  err.reason = "token_rejected";
  return err;
}

export function normalizePullRequest(row, { host = HOST, owner, repo, now, epicId = null, taskId = null } = {}) {
  const updatedRaw = Date.parse(row?.updated_at);
  const mergedRaw = row?.merged_at ? Date.parse(row.merged_at) : NaN;
  const closedRaw = row?.closed_at ? Date.parse(row.closed_at) : NaN;
  const number = Number(row?.number);
  return {
    host,
    owner,
    repo,
    number,
    url: row?.html_url ?? `https://github.com/${owner}/${repo}/pull/${number}`,
    state: prStateFromApi(row),
    title: typeof row?.title === "string" ? row.title : null,
    head: row?.head?.ref ?? "",
    base: row?.base?.ref ?? "",
    epic_id: epicId ?? null,
    task_id: taskId ?? null,
    updated_at: Number.isFinite(updatedRaw) ? updatedRaw : now,
    merged_at: Number.isFinite(mergedRaw) ? mergedRaw : null,
    closed_at: Number.isFinite(closedRaw) ? closedRaw : null,
    last_seen_at: now,
    created_at: now,
  };
}

export function upsertPullRequestRow(store, record) {
  store.db.prepare(`
    INSERT INTO github_pull_requests(
      host, owner, repo, number, url, state, title, head, base,
      epic_id, task_id, updated_at, merged_at, closed_at, last_seen_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(host, owner, repo, number) DO UPDATE SET
      url=excluded.url,
      state=excluded.state,
      title=excluded.title,
      head=excluded.head,
      base=excluded.base,
      epic_id=excluded.epic_id,
      task_id=excluded.task_id,
      updated_at=excluded.updated_at,
      merged_at=excluded.merged_at,
      closed_at=excluded.closed_at,
      last_seen_at=excluded.last_seen_at
  `).run(
    record.host, record.owner, record.repo, record.number, record.url,
    record.state, record.title, record.head, record.base,
    record.epic_id, record.task_id, record.updated_at,
    record.merged_at, record.closed_at, record.last_seen_at, record.created_at,
  );
  return store.db.prepare(
    "SELECT * FROM github_pull_requests WHERE host=? AND owner=? AND repo=? AND number=?"
  ).get(record.host, record.owner, record.repo, record.number);
}

export function refPath(branch) {
  return String(branch).split("/").map((part) => encodeURIComponent(part)).join("/");
}

export function defaultBase(row) {
  const base = row.base ?? "main";
  return base.startsWith("origin/") ? base.slice("origin/".length) : base;
}

export async function openPullRequest({
  store,
  itemId,
  args = {},
  state,
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  version = VERSION,
  refreshAuth = null,
} = {}) {
  const { task, row, epicId, owner, repo, branch } = assertOpenPrTarget(store, itemId, args);
  const authRequest = makeAuthRequest({ store, state, fetchImpl, version, refreshAuth });
  await assertRemoteBranch({ authRequest, owner, repo, branch, store, now });
  const existing = await fetchOpenPrs({ authRequest, owner, repo, branch, store, now });
  const desiredBase = args.base !== undefined ? args.base.trim() : defaultBase(row);
  const { pr, created, updated, desiredBase: finalBase } = existing
    ? await applyExisting({ store, task, owner, repo, args, desiredBase, authRequest, now, found: existing })
    : await createPullRequest({ store, task, owner, repo, branch, args, desiredBase, authRequest, now, fetchOpen: fetchOpenPrs });
  if (!pr || typeof pr.number !== "number") {
    throw new Error("pr_open: GitHub returned no PR number");
  }
  const record = persistPullRequest(store, {
    pr, owner, repo, branch, desiredBase: finalBase, epicId, taskId: task.id, now,
  });
  return openPrResult({ task, owner, repo, record, created, updated });
}
