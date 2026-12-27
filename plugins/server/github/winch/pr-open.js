// pr-open.js — the openPullRequest flow broken into steps: target validation,
// auth-retrying requests, open-PR lookup, update/create branches, and PR row
// persistence. Extracted from pr.js for size; githubRequest and the PR row
// primitives stay in pr.js.

import { existsSync } from "node:fs";
import path from "node:path";
import { attachArtifact } from "./core.js";
import { HOST, assertUsableState } from "./tokens.js";
import {
  API_BASE,
  apiErrorMessage,
  defaultBase,
  githubRequest,
  markRejected,
  normalizePullRequest,
  parseGitHubRepo,
  refPath,
  renderBody,
  upsertPullRequestRow,
  validatePrArgs,
} from "./pr.js";

export function assertOpenPrTarget(store, itemId, args) {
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
  return {
    task,
    row,
    epicId: task.epic_id ?? null,
    owner: parsed.owner,
    repo: parsed.repo,
    branch: row.branch,
  };
}

export function makeAuthRequest({ store, state, fetchImpl, version, refreshAuth }) {
  let authState = state;
  return async (request) => {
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
}


export async function fetchOpenPrs({ authRequest, owner, repo, branch, store, now }) {
  const url = `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls` +
    `?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`;
  const response = await authRequest({ url });
  if (response.status === 401) throw markRejected(store, now());
  if (!response.ok) {
    throw new Error(`pr_open: open PR lookup failed: ${apiErrorMessage(response, "request failed")}`);
  }
  const list = Array.isArray(response.data) ? response.data : [];
  return list.find((p) => p?.head?.ref === branch) ?? list[0] ?? null;
}


export async function assertRemoteBranch({ authRequest, owner, repo, branch, store, now }) {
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
}


export async function applyExisting({ store, task, owner, repo, args, desiredBase, authRequest, now, found }) {
  const url = found.html_url ?? `https://github.com/${owner}/${repo}/pull/${found.number}`;
  const parentId = task.story_id ?? task.parent_id ?? task.id;
  const child = store.item.byChild(parentId, `hitl:pr:${url}`, 0);
  const artifactAttached = store.artifact.listFor(task.id).some((a) => a.uri === url);
  const alreadyAttached = Boolean(child) && artifactAttached;
  if (task.status !== "in_progress" && !alreadyAttached) {
    throw new Error(`pr_open: ${task.id} is ${task.status}, not in_progress — attach the PR artifact while in_progress`);
  }
  const patch = {};
  if (args.title !== undefined) patch.title = args.title;
  if (args.base !== undefined) patch.base = desiredBase;
  if (args.body !== undefined) patch.body = renderBody(args.body);
  if (Object.keys(patch).length === 0) return { pr: found, updated: false, created: false, desiredBase };
  const nextBase = args.base !== undefined ? args.base.trim() : desiredBase;
  const patchResponse = await authRequest({
    method: "PATCH",
    url: `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${found.number}`,
    body: patch,
  });
  if (patchResponse.status === 401) throw markRejected(store, now());
  if (!patchResponse.ok) {
    throw new Error(`pr_open: PR update failed: ${apiErrorMessage(patchResponse, "request failed")}`);
  }
  return { pr: { ...found, ...patchResponse.data }, updated: true, created: false, desiredBase: nextBase };
}


export async function createPullRequest({ store, task, owner, repo, branch, args, desiredBase, authRequest, now, fetchOpen }) {
  if (task.status !== "in_progress") {
    throw new Error(`pr_open: ${task.id} is ${task.status}, not in_progress — attach the PR artifact while in_progress`);
  }
  const body = typeof args.body === "string" ? renderBody(args.body) : "";
  if (body.trim() === "") {
    throw new Error("pr_open: body is required when opening a PR — describe what changed and how it was verified");
  }
  const title = args.title ?? task.title;
  const postBody = { title, body, head: branch, base: desiredBase };
  const postResponse = await authRequest({
    method: "POST",
    url: `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
    body: postBody,
  });
  if (postResponse.status === 401) throw markRejected(store, now());
  if (postResponse.status === 422) {
    const winner = await fetchOpen({ authRequest, owner, repo, branch, store, now });
    if (winner) return { pr: winner, created: false, updated: false, desiredBase };
    throw new Error(`pr_open: PR create failed: ${apiErrorMessage(postResponse, "request failed")}`);
  }
  if (!postResponse.ok) {
    throw new Error(`pr_open: PR create failed: ${apiErrorMessage(postResponse, "request failed")}`);
  }
  return { pr: postResponse.data, created: true, updated: false, desiredBase };
}


export function persistPullRequest(store, { pr, owner, repo, branch, desiredBase, epicId, taskId, now }) {
  const stamp = now();
  const record = normalizePullRequest(
    { ...pr, head: pr.head ?? { ref: branch }, base: pr.base ?? { ref: desiredBase } },
    { owner, repo, now: stamp, epicId, taskId },
  );
  if (record.state === "OPEN" && (pr.merged_at === null || pr.merged_at === undefined)) record.state = "OPEN";
  record.head = pr.head?.ref ?? branch;
  record.base = pr.base?.ref ?? desiredBase;
  if (typeof pr.title === "string") record.title = pr.title;
  upsertPullRequestRow(store, record);
  attachArtifact(store, {
    itemId: taskId,
    kind: "pr",
    uri: record.url,
    label: `PR #${record.number}`,
  });
  return record;
}


export function openPrResult({ task, owner, repo, record, created, updated }) {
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

