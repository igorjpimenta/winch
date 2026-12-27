// repo-create.js — creates a github.com repository through the REST API,
// registers and binds it to the task, and optionally checks out a worktree
// with token-authenticated git env. It never invokes `gh` or puts the token
// in a URL or argv.

import { HOST, assertUsableState, markTokenInvalidated } from "./tokens.js";
import { pushEnv } from "./git-push.js";
import { API_BASE, githubRequest, repoKey } from "./pr.js";
import { VERSION } from "./version.js";

const REPO_NAME = /^(?!-)[A-Za-z0-9._-]{1,100}$/;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const BRANCH = /^[A-Za-z0-9._/-]+$/;

function booleanArg(args, key, fallback) {
  if (args[key] === undefined) return fallback;
  if (typeof args[key] !== "boolean") throw new Error(`create: ${key} must be a boolean`);
  return args[key];
}

function validateName(args) {
  if (args.name === undefined) throw new Error("create: name is required");
  if (typeof args.name !== "string") throw new Error("create: name must be a string");
  const name = args.name.trim();
  if (!name) throw new Error("create: name is required");
  if (name === "." || name === ".." || !REPO_NAME.test(name)) {
    throw new Error(`create: invalid repository name: ${name}`);
  }
  return name;
}

function validateOwner(args) {
  if (args.owner === undefined) return null;
  if (typeof args.owner !== "string") throw new Error("create: owner must be a string");
  const trimmed = args.owner.trim();
  if (!trimmed || !OWNER.test(trimmed)) throw new Error(`create: invalid repository owner: ${args.owner}`);
  return trimmed;
}

export function validateCreateArgs(args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("create: args must be an object");
  }
  const name = validateName(args);
  const owner = validateOwner(args);

  if (args.description !== undefined && typeof args.description !== "string") {
    throw new Error("create: description must be a string");
  }

  const isPrivate = booleanArg(args, "private", true);
  const autoInit = booleanArg(args, "auto_init", true);
  const checkout = booleanArg(args, "checkout", true);
  if (checkout && !autoInit) {
    throw new Error("create: auto_init must be true when checkout is true");
  }

  return {
    name,
    owner,
    description: args.description,
    isPrivate,
    autoInit,
    checkout,
  };
}

function markRejected(store, at) {
  markTokenInvalidated(store, HOST, "token_rejected", at);
  const err = new Error("plugin disabled: token_rejected");
  err.code = "plugin_disabled";
  err.reason = "token_rejected";
  return err;
}

function createdRepoIdentity(data) {
  const fullMatch = /^([^/\s]+)\/([^/\s]+)$/.exec(String(data?.full_name ?? ""));
  const owner = typeof data?.owner?.login === "string" && data.owner.login !== ""
    ? data.owner.login
    : fullMatch?.[1] ?? null;
  const repo = typeof data?.name === "string" && data.name !== ""
    ? data.name
    : fullMatch?.[2] ?? null;
  if (!owner || !repo || !OWNER.test(owner) || !REPO_NAME.test(repo)) {
    throw new Error("create: GitHub returned no valid repository identity");
  }
  return { owner, repo };
}

function createdBase(data) {
  const branch = typeof data?.default_branch === "string" ? data.default_branch.trim() : "";
  if (
    branch && branch !== "." && branch !== ".." && !branch.startsWith("-") &&
    !branch.includes("..") && BRANCH.test(branch)
  ) {
    return branch;
  }
  return "main";
}

export async function createGitHubRepo({
  store,
  itemId,
  args = {},
  state,
  env = process.env,
  fetchImpl = fetch,
  refreshAuth = null,
  now = Date.now,
  version = VERSION,
} = {}) {
  assertCreateTarget(store, itemId);
  const options = validateCreateArgs(args);
  const { body, requestUrl } = createRequestTarget(options);
  const { response, authState } = await requestCreatedRepo({ store, requestUrl, body, state, fetchImpl, version, refreshAuth, now });
  const data = response.data ?? {};
  const { owner, repo, key, repoUrl, htmlUrl, base } = createdRepoUrl(data);
  const row = await bindCreatedRepo(store, {
    itemId, repoUrl, base, checkout: options.checkout, env, token: authState.token,
  });
  return createdRepoResult({ itemId, data, options, owner, repo, key, htmlUrl, row });
}

function assertCreateTarget(store, itemId) {
  if (!itemId) throw new Error("create requires itemId");
  const task = store.task.get(itemId);
  if (!task) throw new Error(`create: not found: ${itemId}`);
  if (store.repo.get(itemId)) {
    throw new Error(`create: ${itemId} already has a bound repository — use the existing binding`);
  }
}

function createRequestTarget(options) {
  const body = {
    name: options.name,
    private: options.isPrivate,
    auto_init: options.autoInit,
  };
  if (options.description !== undefined) body.description = options.description;
  const requestUrl = options.owner
    ? `${API_BASE}/orgs/${encodeURIComponent(options.owner)}/repos`
    : `${API_BASE}/user/repos`;
  return { body, requestUrl };
}

async function requestCreatedRepo({ store, requestUrl, body, state, fetchImpl, version, refreshAuth, now }) {
  const postRepo = (token) => githubRequest({ method: "POST", url: requestUrl, token, body, fetchImpl, version });
  let response = await postRepo(state.token);
  let authState = state;
  if (response.status === 401 && refreshAuth) {
    const refreshed = await refreshAuth();
    if (refreshed) {
      assertUsableState(refreshed);
      if (refreshed.token !== authState.token) {
        authState = refreshed;
        response = await postRepo(authState.token);
      }
    }
  }
  if (response.status === 401) throw markRejected(store, now());
  if (!response.ok) {
    throw new Error(`create: GitHub repository create failed: ${response.error ?? "request failed"}`);
  }
  return { response, authState };
}

function createdRepoUrl(data) {
  const { owner, repo } = createdRepoIdentity(data);
  const key = repoKey({ owner, repo });
  const repoUrl = `https://github.com/${owner}/${repo}.git`;
  const htmlUrl = typeof data.html_url === "string" && data.html_url.startsWith("https://github.com/")
    ? data.html_url
    : `https://github.com/${owner}/${repo}`;
  return { owner, repo, key, repoUrl, htmlUrl, base: createdBase(data) };
}

async function bindCreatedRepo(store, { itemId, repoUrl, base, checkout, env, token }) {
  store.repo.remoteAdd({ remote: repoUrl });
  let row = store.repo.bind({ itemId, remote: repoUrl, base });
  if (checkout) {
    row = await store.repo.checkout({
      itemId,
      env: pushEnv(env, token),
    });
  }
  return row;
}

function createdRepoResult({ itemId, data, options, owner, repo, key, htmlUrl, row }) {
  return {
    itemId,
    host: HOST,
    owner,
    repo,
    key,
    url: htmlUrl,
    private: typeof data.private === "boolean" ? data.private : options.isPrivate,
    branch: row.branch,
    base: row.base,
    path: row.path,
    state: row.state,
    error: row.error ?? null,
    checkedOut: row.state === "ready",
    created: true,
  };
}
