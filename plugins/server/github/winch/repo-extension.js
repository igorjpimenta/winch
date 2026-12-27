// repo-extension.js — GitHub verbs added to the core `repo` capability and
// the local-only `github` block added to its read. All network and state
// work lives behind these prepare verbs; the read decrypts only to evaluate
// credential state and never writes or calls GitHub.

import { existsSync } from "node:fs";
import path from "node:path";
import {
  HOST,
  evaluateCredentials,
} from "./tokens.js";
import { refreshStoredCredentials, requireFreshCredentials } from "./oauth.js";
import { openPullRequest, parseGitHubRepo } from "./pr.js";
import { createGitHubRepo } from "./repo-create.js";
import { pushWithToken, headSha } from "./git-push.js";
import { listGitHubRepos, syncRepo } from "./sync.js";

export const verbs = {
  create: {
    class: "prepare",
    network: true,
    summary: "create a github.com repository, bind it to the task, and check out its worktree",
    args: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: { type: "string", description: "repository name (letters, digits, '.', '_' or '-')" },
        owner: { type: "string", description: "GitHub organization or account; defaults to the authenticated user" },
        private: { type: "boolean", description: "create a private repository; defaults to true" },
        description: { type: "string", description: "repository description" },
        auto_init: { type: "boolean", description: "initialize with a README so the default branch exists; defaults to true" },
        checkout: { type: "boolean", description: "bind the repository and check out a task worktree; defaults to true" },
      },
    },
  },
  push: {
    class: "prepare",
    network: true,
    summary: "push the task branch to github.com over token-authenticated HTTPS",
    args: { type: "object", additionalProperties: false, properties: {} },
  },
  pr_open: {
    class: "prepare",
    network: true,
    summary: "open or update the task branch pull request, link it in winch's database and attach the review artifact",
    args: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", description: "PR title; defaults to the task title" },
        body: {
          type: "string",
          description:
            "PR body Markdown; required when creating a PR. Describe what changed, why, how it was verified, " +
            "and follow the repository's pull request template when one exists. Do not include winch item ids " +
            "or Backlog:/Backlog-Task:/Release: marker lines — winch keeps the PR-to-task link in its own database.",
        },
        base: { type: "string", description: "base branch; defaults to the task's bound base" },
      },
    },
  },
  sync: {
    class: "prepare",
    network: true,
    summary: "sync merged and closed pull requests for the task's github.com repository",
    args: { type: "object", additionalProperties: false, properties: {} },
  },
};

function requireCheckedOutGitHubRepo(store, itemId) {
  if (!itemId) throw new Error("itemId is required");
  const task = store.task.get(itemId);
  if (!task) throw new Error(`not found: ${itemId}`);
  const row = store.repo.get(itemId);
  if (!row) throw new Error(`${itemId} has no bound repository — bind and checkout first`);
  const parsed = parseGitHubRepo(row.repo_id);
  if (!parsed) {
    throw new Error(`unsupported host for ${row.repo_id} — only github.com is supported`);
  }
  if (row.state !== "ready" || !row.path || !existsSync(path.join(row.path, ".git"))) {
    throw new Error(`${itemId} has no ready worktree — run capability repo checkout first`);
  }
  if (!row.branch) throw new Error(`${itemId} has no bound branch`);
  return { task, row, ...parsed };
}

export const actions = {
  async create({ store, itemId, args = {} }) {
    const state = await requireFreshCredentials({ store, env: process.env, host: HOST });
    return createGitHubRepo({
      store,
      itemId,
      args,
      state,
      env: process.env,
      refreshAuth: () => refreshStoredCredentials({ store, env: process.env, host: HOST }),
    });
  },

  async push({ store, itemId, execFileImpl } = {}) {
    const state = await requireFreshCredentials({ store, env: process.env, host: HOST });
    const { row, owner, repo } = requireCheckedOutGitHubRepo(store, itemId);
    const branch = row.branch;
    await pushWithToken({
      worktree: row.path,
      branch,
      owner,
      repo,
      token: state.token,
      env: process.env,
      ...(execFileImpl ? { execFileImpl } : {}),
    });
    const sha = await headSha({ worktree: row.path, env: process.env, ...(execFileImpl ? { execFileImpl } : {}) });
    const at = Date.now();
    store.db.prepare(`
      UPDATE github_pull_requests
         SET head=?, updated_at=?
       WHERE host=? AND owner=? AND repo=? AND head=?
    `).run(branch, at, HOST, owner, repo, branch);
    return {
      itemId,
      host: HOST,
      owner,
      repo,
      branch,
      headSha: sha,
      pushed: true,
    };
  },

  async pr_open({ store, itemId, args = {} }) {
    const state = await requireFreshCredentials({ store, env: process.env, host: HOST });
    return openPullRequest({
      store,
      itemId,
      args,
      state,
      env: process.env,
      refreshAuth: () => refreshStoredCredentials({ store, env: process.env, host: HOST }),
    });
  },

  async sync({ store, itemId }) {
    const state = await requireFreshCredentials({ store, env: process.env, host: HOST });
    if (!itemId) throw new Error("itemId is required");
    const task = store.task.get(itemId);
    if (!task) throw new Error(`not found: ${itemId}`);
    const row = store.repo.get(itemId);
    if (!row) throw new Error(`${itemId} has no bound repository — bind first`);
    const parsed = parseGitHubRepo(row.repo_id);
    if (!parsed) {
      throw new Error(`unsupported host for ${row.repo_id} — only github.com is supported`);
    }
    const summary = await syncRepo({
      store,
      host: HOST,
      owner: parsed.owner,
      repo: parsed.repo,
      token: state.token,
      env: process.env,
      refreshAuth: () => refreshStoredCredentials({ store, env: process.env, host: HOST }),
    });
    return { itemId, ...summary };
  },
};

function safeReadJsonRow(store, sql, ...params) {
  try {
    return store.db.prepare(sql).get(...params) ?? null;
  } catch {
    return null;
  }
}

export function githubRepoRead({ store, itemId }) {
  const row = store.repo.get(itemId);
  const parsed = parseGitHubRepo(row?.repo_id);
  const state = evaluateCredentials({ store, env: process.env, host: HOST });

  const prRow = latestPullRequestRow(store, itemId, parsed);
  const cursor = syncCursorRow(store, parsed);

  return {
    github: {
      connected: Boolean(parsed) && state.connected,
      host: parsed ? parsed.host : null,
      owner: parsed ? parsed.owner : null,
      repo: parsed ? parsed.repo : null,
      pr: prRow
        ? {
            number: prRow.number,
            url: prRow.url,
            state: prRow.state,
            head: prRow.head,
            base: prRow.base,
            updatedAt: prRow.updated_at,
          }
        : null,
      lastSyncedAt: cursor?.last_synced_at ?? null,
      disabled: state.disabled,
      reason: state.disabled ? state.reason : null,
    },
  };
}

function latestPullRequestRow(store, itemId, parsed) {
  return parsed
    ? safeReadJsonRow(
        store,
        `SELECT * FROM github_pull_requests
          WHERE task_id=? AND host=? AND owner=? AND repo=?
          ORDER BY updated_at DESC, number DESC LIMIT 1`,
        itemId,
        HOST,
        parsed.owner,
        parsed.repo,
      )
    : safeReadJsonRow(
        store,
        `SELECT * FROM github_pull_requests
          WHERE task_id=?
          ORDER BY updated_at DESC, number DESC LIMIT 1`,
        itemId,
      );
}

function syncCursorRow(store, parsed) {
  return parsed
    ? safeReadJsonRow(
        store,
        "SELECT * FROM github_sync_cursors WHERE host=? AND owner=? AND repo=?",
        HOST,
        parsed.owner,
        parsed.repo,
      )
    : null;
}
