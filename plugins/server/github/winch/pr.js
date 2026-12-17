// pr.js — GitHub REST PR lookup/create/update, canonical marker rendering,
// and PR row persistence. Token material rides only in the Authorization
// header of API requests and is redacted from any echoed error text.

import { existsSync } from "node:fs";
import path from "node:path";
import { attachArtifact } from "./core.js";
import { HOST, assertUsableState, markTokenInvalidated } from "./tokens.js";
import { redact } from "./oauth.js";
import { PLUGIN_VERSION } from "./migrations.js";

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

export function parseMarkers(body = "") {
  const text = typeof body === "string" ? body : "";
  const epic = /^\s*Backlog:\s*(\S+)/m.exec(text);
  const task = /^\s*Backlog-Task:\s*(\S+)/m.exec(text);
  return { epicId: epic ? epic[1] : null, taskId: task ? task[1] : null };
}

export function stripMarkerLines(body = "") {
  return String(body ?? "")
    .split("\n")
    .filter((line) => !/^\s*(?:Backlog(?:-Task)?|Release):/i.test(line))
    .join("\n")
    .replace(/\s+$/, "");
}

export function renderBody(prose, { epicId, taskId }) {
  const clean = String(prose ?? "").replace(/\s+$/, "");
  const block = `Backlog: ${epicId}\nBacklog-Task: ${taskId}`;
  return clean === "" ? block : `${clean}\n\n${block}`;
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
  if (typeof args.body === "string" && RESERVED_MARKER_LINE.test(args.body)) {
    throw new Error("pr_open: body must not contain reserved Backlog:/Backlog-Task:/Release: marker lines");
  }
}

export async function githubRequest({
  method = "GET",
  url,
  token,
  fetchImpl = fetch,
  body = null,
  timeoutMs = 15_000,
  version = PLUGIN_VERSION,
} = {}) {
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": `winch-github/${version}`,
  };
  if (body !== null) headers["content-type"] = "application/json";
  let res;
  let text = "";
  try {
    res = await fetchImpl(url, {
      method,
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    return {
      ok: false,
      status: 0,
      headers: null,
      data: null,
      text: "",
      error: `network error: ${redact(err?.message ?? err, [token])}`,
    };
  }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  return {
    ok: res.ok,
    status: res.status,
    headers: res.headers,
    data,
    text: redact(text, [token]),
    error: res.ok ? null : `HTTP ${res.status}${data?.message ? `: ${redact(data.message, [token])}` : ""}`,
  };
}

function apiErrorMessage(response, fallback) {
  if (response?.error) return response.error;
  if (response?.data?.message) return redact(response.data.message);
  return fallback;
}

function markRejected(store, now) {
  markTokenInvalidated(store, HOST, "token_rejected", now);
  const err = new Error("plugin disabled: token_rejected");
  err.code = "plugin_disabled";
  err.reason = "token_rejected";
  return err;
}

export function normalizePullRequest(row, { host = HOST, owner, repo, now, epicId = null, taskId = null } = {}) {
  const markers = parseMarkers(row?.body ?? "");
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
    epic_id: epicId ?? markers.epicId,
    task_id: taskId ?? markers.taskId,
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

function refPath(branch) {
  return String(branch).split("/").map((part) => encodeURIComponent(part)).join("/");
}

function defaultBase(row) {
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
  version = PLUGIN_VERSION,
  refreshAuth = null,
} = {}) {
  if (!itemId) throw new Error("pr_open requires itemId");
  validatePrArgs(args);
  const task = store.task.get(itemId);
  if (!task) throw new Error(`pr_open: not found: ${itemId}`);
  const row = store.repo.get(itemId);
  if (!row) throw new Error(`pr_open: ${itemId} has no bound repository — bind and checkout first`);
  const parsed = parseGitHubRepo(row.repo_id);
  if (!parsed) throw new Error(`pr_open: unsupported host for ${row.repo_id} — only github.com is supported`);
  if (!row.branch) throw new Error(`pr_open: ${itemId} has no bound branch`);
  if (row.state !== "ready" || !row.path || !existsSync(path.join(row.path, ".git"))) {
    throw new Error(`pr_open: ${itemId} has no ready worktree — run capability repo checkout first`);
  }
  const epicId = task.epic_id;
  if (!epicId) throw new Error(`pr_open: task ${itemId} has no epic to mark`);
  const { owner, repo } = parsed;
  const branch = row.branch;
  const markers = { epicId, taskId: task.id };

  let authState = state;
  const authRequest = async (request) => {
    const first = await githubRequest({
      ...request,
      token: authState.token,
      fetchImpl,
      version,
    });
    if (first.status !== 401 || !refreshAuth) return first;
    const refreshed = await refreshAuth();
    if (!refreshed) return first;
    assertUsableState(refreshed);
    if (refreshed.token === authState.token) return first;
    authState = refreshed;
    return githubRequest({
      ...request,
      token: authState.token,
      fetchImpl,
      version,
    });
  };
  const fetchOpenPrs = async () => {
    const url = `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls` +
      `?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`;
    const response = await authRequest({ url });
    if (response.status === 401) throw markRejected(store, now());
    if (!response.ok) {
      throw new Error(`pr_open: open PR lookup failed: ${apiErrorMessage(response, "request failed")}`);
    }
    const list = Array.isArray(response.data) ? response.data : [];
    return list.find((p) => p?.head?.ref === branch) ?? list[0] ?? null;
  };

  const refResponse = await authRequest({
    url: `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${refPath(branch)}`,
  });
  if (refResponse.status === 401) throw markRejected(store, now());
  if (refResponse.status === 404) {
    throw new Error(`pr_open: remote branch ${branch} does not exist on github.com/${owner}/${repo} — run push first`);
  }
  if (!refResponse.ok) {
    throw new Error(`pr_open: branch check failed: ${apiErrorMessage(refResponse, "request failed")}`);
  }

  let existing = await fetchOpenPrs();
  let pr = null;
  let created = false;
  let updated = false;
  let desiredBase = args.base !== undefined ? args.base.trim() : defaultBase(row);

  const applyExisting = async (found) => {
    const url = found.html_url ?? `https://github.com/${owner}/${repo}/pull/${found.number}`;
    const parentId = task.story_id ?? task.parent_id ?? task.id;
    const child = store.item.byChild(parentId, `hitl:pr:${url}`, 0);
    const artifactAttached = store.artifact.listFor(task.id).some((a) => a.uri === url);
    const alreadyAttached = Boolean(child) && artifactAttached;
    if (task.status !== "in_progress" && !alreadyAttached) {
      throw new Error(`pr_open: ${task.id} is ${task.status}, not in_progress — attach the PR artifact while in_progress`);
    }
    const existingMarkers = parseMarkers(found.body ?? "");
    const markersMatch = existingMarkers.epicId === epicId && existingMarkers.taskId === task.id;
    const patch = {};
    if (args.title !== undefined) patch.title = args.title;
    if (args.base !== undefined) patch.base = desiredBase;
    if (args.body !== undefined) patch.body = renderBody(args.body, markers);
    else if (!markersMatch) patch.body = renderBody(stripMarkerLines(found.body ?? ""), markers);
    if (Object.keys(patch).length === 0) return { pr: found, updated: false };
    if (args.base !== undefined) desiredBase = args.base.trim();
    const patchResponse = await authRequest({
      method: "PATCH",
      url: `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${found.number}`,
      body: patch,
    });
    if (patchResponse.status === 401) throw markRejected(store, now());
    if (!patchResponse.ok) {
      throw new Error(`pr_open: PR update failed: ${apiErrorMessage(patchResponse, "request failed")}`);
    }
    return { pr: { ...found, ...patchResponse.data }, updated: true };
  };

  if (existing) {
    const result = await applyExisting(existing);
    pr = result.pr;
    updated = result.updated;
  } else {
    if (task.status !== "in_progress") {
      throw new Error(`pr_open: ${task.id} is ${task.status}, not in_progress — attach the PR artifact while in_progress`);
    }
    const body = renderBody(args.body ?? "", markers);
    const title = args.title ?? task.title;
    const postBody = { title, body, head: branch, base: desiredBase };
    const postResponse = await authRequest({
      method: "POST",
      url: `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      body: postBody,
    });
    if (postResponse.status === 401) throw markRejected(store, now());
    if (postResponse.status === 422) {
      const winner = await fetchOpenPrs();
      if (winner) {
        pr = winner;
        existing = winner;
        created = false;
      } else {
        throw new Error(`pr_open: PR create failed: ${apiErrorMessage(postResponse, "request failed")}`);
      }
    } else if (!postResponse.ok) {
      throw new Error(`pr_open: PR create failed: ${apiErrorMessage(postResponse, "request failed")}`);
    } else {
      pr = postResponse.data;
      created = true;
    }
  }

  if (!pr || typeof pr.number !== "number") {
    throw new Error("pr_open: GitHub returned no PR number");
  }
  const stamp = now();
  const record = normalizePullRequest(
    { ...pr, head: pr.head ?? { ref: branch }, base: pr.base ?? { ref: desiredBase } },
    { owner, repo, now: stamp, epicId, taskId: task.id },
  );
  if (record.state === "OPEN" && pr.merged_at == null) record.state = "OPEN";
  record.head = pr.head?.ref ?? branch;
  record.base = pr.base?.ref ?? desiredBase;
  if (typeof pr.title === "string") record.title = pr.title;
  upsertPullRequestRow(store, record);
  attachArtifact(store, {
    itemId: task.id,
    kind: "pr",
    uri: record.url,
    label: `PR #${record.number}`,
  });
  return {
    itemId: task.id,
    host: HOST,
    owner,
    repo,
    number: record.number,
    url: record.url,
    state: record.state,
    title: record.title,
    head: record.head,
    base: record.base,
    updatedAt: record.updated_at,
    created,
    updated,
  };
}
