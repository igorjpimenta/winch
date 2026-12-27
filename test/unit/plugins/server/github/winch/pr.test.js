import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RESERVED_MARKER_LINE,
  githubRequest,
  normalizePullRequest,
  openPullRequest,
  parseGitHubRepo,
  prStateFromApi,
  renderBody,
  repoKey,
  upsertPullRequestRow,
  validatePrArgs,
} from "../../../../../../plugins/server/github/winch/pr.js";
import { HOST, evaluateCredentials, parseTokenKey, writeTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import {
  TOKEN_KEY,
  bindGithubTask,
  fakeFetch,
  makePluginStore,
  response,
  samplePr,
  seedTask,
  withEnv,
} from "./_helpers.js";

function handleRefRoute(mock, u, method) {
  if (method === "GET" && u.pathname.includes("/git/ref/heads/")) {
    if (mock.refStatus !== 200) return response(mock.refStatus, { message: "Not Found" });
    return response(200, { object: { sha: "abc" } });
  }
  return null;
}

function handlePullsRoutes(mock, u, method, body) {
  if (method === "GET" && u.pathname.endsWith("/pulls")) {
    mock.listCalls++;
    return response(200, mock.prs);
  }
  if (method === "POST" && u.pathname.endsWith("/pulls")) {
    if (mock.postStatus !== 201) return response(mock.postStatus, { message: "Validation Failed" });
    const number = mock.prs.length ? Math.max(...mock.prs.map((p) => p.number)) + 1 : 42;
    const pr = samplePr({
      number,
      url: `https://github.com/acme/site/pull/${number}`,
      html_url: `https://github.com/acme/site/pull/${number}`,
      title: body.title,
      body: body.body,
      head: { ref: body.head },
      base: { ref: body.base },
      updated_at: "2026-12-16T12:00:00Z",
    });
    mock.prs.push(pr);
    return response(201, pr);
  }
  if (method === "PATCH" && /\/pulls\/\d+$/.test(u.pathname)) {
    const n = Number(u.pathname.split("/").pop());
    const pr = mock.prs.find((p) => p.number === n);
    if (mock.patchStatus !== 200) return response(mock.patchStatus, { message: "Patch Failed" });
    Object.assign(pr, body, { updated_at: "2026-12-16T13:00:00Z" });
    return response(200, pr);
  }
  return null;
}

function mockGitHub(state = {}) {
  const mock = { refStatus: 200, prs: [], postStatus: 201, patchStatus: 200, listCalls: 0, calls: [] };
  Object.assign(mock, state);
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(String(url));
    const method = opts.method ?? "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    mock.calls.push({ method, url: String(url), headers: opts.headers ?? {}, body });
    const routed = handleRefRoute(mock, u, method) ?? handlePullsRoutes(mock, u, method, body);
    if (routed !== null) return routed;
    throw new Error(`unexpected request ${method} ${url}`);
  };
  mock.fetchImpl = fetchImpl;
  return mock;
}

function assertSavedPullRequest(store, task, row) {
  const saved = store.db.prepare("SELECT * FROM github_pull_requests WHERE number=42").get();
  assert.equal(saved.epic_id, task.epic_id);
  assert.equal(saved.task_id, task.id);
  assert.equal(saved.state, "OPEN");
  const artifacts = store.artifact.listFor(task.id);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].kind, "pr");
  assert.equal(artifacts[0].uri, "https://github.com/acme/site/pull/42");
  const child = store.item.byChild(task.story_id, `hitl:pr:${artifacts[0].uri}`, 0);
  assert.ok(child);
  assert.equal(child.assignee_agent, "human");
  assert.equal(child.assignee_harness, "human_in_the_loop");
  assert.ok(store.dep.get(task.id, child.id));
}

test("repo keys and PR state mapping accept only github.com keys", () => {
  assert.deepEqual(parseGitHubRepo("github.com/acme/site"), { host: "github.com", owner: "acme", repo: "site" });
  assert.equal(parseGitHubRepo("gitlab.com/acme/site"), null);
  assert.equal(parseGitHubRepo("github.com/acme"), null);
  assert.equal(repoKey({ owner: "acme", repo: "site" }), "github.com/acme/site");
  assert.equal(prStateFromApi({ state: "open" }), "OPEN");
  assert.equal(prStateFromApi({ state: "closed" }), "CLOSED");
  assert.equal(prStateFromApi({ state: "closed", merged_at: "2026-12-16T00:00:00Z" }), "MERGED");
  assert.equal(prStateFromApi({ state: "merged" }), "MERGED");
});

test("renderBody trims trailing whitespace and keeps prose free of markers", () => {
  assert.equal(renderBody("hello  "), "hello");
  assert.equal(renderBody("Details\n"), "Details");
  assert.equal(RESERVED_MARKER_LINE.test("  backlog-task: T1"), true);
  assert.equal(RESERVED_MARKER_LINE.test("release: x"), true);
  assert.equal(RESERVED_MARKER_LINE.test("Normal prose"), false);
});

test("validatePrArgs rejects bad types, empty base, empty body and reserved marker lines", () => {
  assert.doesNotThrow(() => validatePrArgs({}));
  assert.doesNotThrow(() => validatePrArgs({ title: "t", body: "b", base: "develop" }));
  assert.throws(() => validatePrArgs({ title: 1 }), /title must be a string/);
  assert.throws(() => validatePrArgs({ body: [] }), /body must be a string/);
  assert.throws(() => validatePrArgs({ base: "  " }), /base must be non-empty/);
  assert.throws(() => validatePrArgs({ body: "  \n" }), /body must be non-empty/);
  for (const body of ["Backlog: E1", "x\nBacklog-Task: T1", "Release: yes"]) {
    assert.throws(() => validatePrArgs({ body }), /must not contain reserved/);
  }
});

test("normalizePullRequest and upsert preserve created_at while updating state", async (t) => {
  const { store } = await makePluginStore(t);
  const record = normalizePullRequest(samplePr({
    number: 5,
    state: "closed",
    merged_at: "2026-12-16T10:00:00Z",
    body: "Backlog: E9\nBacklog-Task: T9",
    updated_at: "2026-12-16T11:00:00Z",
  }), { owner: "acme", repo: "site", now: 5000 });
  assert.equal(record.state, "MERGED");
  assert.equal(record.epic_id, null);
  assert.equal(record.task_id, null);
  assert.equal(record.updated_at, Date.parse("2026-12-16T11:00:00Z"));
  assert.equal(record.merged_at, Date.parse("2026-12-16T10:00:00Z"));
  const inserted = upsertPullRequestRow(store, record);
  assert.equal(inserted.number, 5);
  assert.equal(inserted.created_at, 5000);
  const updated = upsertPullRequestRow(store, {
    ...record, title: "Changed", state: "CLOSED", merged_at: null, last_seen_at: 6000,
  });
  assert.equal(updated.title, "Changed");
  assert.equal(updated.state, "CLOSED");
  assert.equal(updated.created_at, 5000);
  assert.equal(updated.last_seen_at, 6000);
  const explicit = normalizePullRequest(samplePr({ number: 5 }), { owner: "acme", repo: "site", now: 1, epicId: "E2", taskId: "T2" });
  assert.equal(explicit.epic_id, "E2");
  assert.equal(explicit.task_id, "T2");
});

test("githubRequest sets API headers, posts JSON and redacts token from errors", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return response(201, { ok: true }); };
  const res = await githubRequest({
    method: "POST", url: "https://api.github.com/x", token: "gho_secret", body: { a: 1 }, fetchImpl,
  });
  assert.equal(res.ok, true);
  assert.equal(calls[0].opts.headers.authorization, "Bearer gho_secret");
  assert.equal(calls[0].opts.headers.accept, "application/vnd.github+json");
  assert.equal(calls[0].opts.headers["x-github-api-version"], "2022-11-28");
  assert.equal(calls[0].opts.body, JSON.stringify({ a: 1 }));

  const redacted = await githubRequest({
    url: "https://api.github.com/x", token: "gho_secret",
    fetchImpl: async () => response(401, { message: "bad token gho_secret" }),
  });
  assert.equal(redacted.ok, false);
  assert.equal(redacted.status, 401);
  assert.equal(redacted.error.includes("gho_secret"), false);
  assert.match(redacted.error, /HTTP 401: bad token \[REDACTED\]/);

  const network = await githubRequest({
    url: "https://api.github.com/x", token: "gho_secret",
    fetchImpl: async () => { throw new Error("dial failed gho_secret"); },
  });
  assert.equal(network.status, 0);
  assert.equal(network.ok, false);
  assert.match(network.error, /network error: dial failed \[REDACTED\]/);
});

test("openPullRequest validates task, repo, branch and worktree before network", async (t) => {
  const { store } = await makePluginStore(t);
  const fetchImpl = fakeFetch(() => { throw new Error("network must not run"); });
  await assert.rejects(() => openPullRequest({ store, itemId: null, state: { token: "t" }, fetchImpl }), /requires itemId/);
  await assert.rejects(() => openPullRequest({ store, itemId: "missing", state: { token: "t" }, fetchImpl }), /not found/);
  const { task } = seedTask(store);
  await assert.rejects(() => openPullRequest({ store, itemId: task.id, state: { token: "t" }, fetchImpl }), /no bound repository/);
  const row = bindGithubTask(store, task);
  store.db.prepare("UPDATE repo_checkouts SET branch='' WHERE id=?").run(row.id);
  await assert.rejects(() => openPullRequest({ store, itemId: task.id, state: { token: "t" }, fetchImpl }), /no bound branch/);
  bindGithubTask(store, task, { branch: "winch/x" });
  store.db.prepare("UPDATE repo_checkouts SET state='bound' WHERE id=?").run(row.id);
  await assert.rejects(() => openPullRequest({ store, itemId: task.id, state: { token: "t" }, fetchImpl }), /no ready worktree/);
  assert.equal(fetchImpl.calls.length, 0);
});

test("openPullRequest refuses a missing remote branch and points at push", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  bindGithubTask(store, task);
  const mock = mockGitHub({ refStatus: 404 });
  await assert.rejects(
    () => openPullRequest({ store, itemId: task.id, state: { token: "gho_t" }, fetchImpl: mock.fetchImpl }),
    /remote branch .* does not exist .* run push first/,
  );
  assert.equal(mock.calls.some((c) => c.method === "POST" || c.method === "PATCH"), false);
});

test("openPullRequest creates a PR once with prose body, database link, artifact and HITL child", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  const row = bindGithubTask(store, task);
  const mock = mockGitHub();
  const result = await openPullRequest({
    store, itemId: task.id, args: { title: "Custom", body: "Details", base: "develop" },
    state: { token: "gho_t" }, fetchImpl: mock.fetchImpl, now: () => 7777,
  });
  assert.equal(result.created, true);
  assert.equal(result.updated, false);
  assert.equal(result.number, 42);
  assert.equal(result.head, row.branch);
  assert.equal(result.base, "develop");
  const post = mock.calls.find((c) => c.method === "POST");
  assert.deepEqual(post.body, {
    title: "Custom",
    body: "Details",
    head: row.branch,
    base: "develop",
  });
  assert.equal(post.headers.authorization, "Bearer gho_t");
  assertSavedPullRequest(store, task, row);
});

test("openPullRequest updates an existing PR only when fields change and attaches once", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  bindGithubTask(store, task);
  const mock = mockGitHub({ prs: [samplePr({ number: 7, html_url: "https://github.com/acme/site/pull/7", body: "Old prose", title: "Old" })] });
  const first = await openPullRequest({ store, itemId: task.id, args: { body: "New prose" }, state: { token: "gho_t" }, fetchImpl: mock.fetchImpl, now: () => 100 });
  assert.equal(first.number, 7);
  assert.equal(first.created, false);
  assert.equal(first.updated, true);
  const patch = mock.calls.find((c) => c.method === "PATCH");
  assert.equal(patch.url, "https://api.github.com/repos/acme/site/pulls/7");
  assert.deepEqual(patch.body, { body: "New prose" });
  assert.equal(mock.calls.some((c) => c.method === "POST"), false);
  const saved = store.db.prepare("SELECT * FROM github_pull_requests WHERE number=7").get();
  assert.equal(saved.epic_id, task.epic_id);
  assert.equal(saved.task_id, task.id);

  const patchesAfterFirst = mock.calls.filter((c) => c.method === "PATCH").length;
  const childrenAfterFirst = store.db.prepare("SELECT COUNT(*) AS n FROM items").get().n;
  const artifactsAfterFirst = store.artifact.listFor(task.id).length;

  const second = await openPullRequest({ store, itemId: task.id, args: {}, state: { token: "gho_t" }, fetchImpl: mock.fetchImpl, now: () => 200 });
  assert.equal(second.updated, false);
  assert.equal(second.created, false);
  assert.equal(mock.calls.filter((c) => c.method === "PATCH").length, patchesAfterFirst);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM items").get().n, childrenAfterFirst);
  assert.equal(store.artifact.listFor(task.id).length, artifactsAfterFirst);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM github_pull_requests").get().n, 1);
});

test("openPullRequest requires a non-empty body when creating and never posts markers", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  bindGithubTask(store, task);
  const mock = mockGitHub();
  await assert.rejects(
    () => openPullRequest({ store, itemId: task.id, args: {}, state: { token: "gho_t" }, fetchImpl: mock.fetchImpl }),
    /body is required when opening a PR/,
  );
  await assert.rejects(
    () => openPullRequest({ store, itemId: task.id, args: { body: "  \n" }, state: { token: "gho_t" }, fetchImpl: mock.fetchImpl }),
    /body must be non-empty/,
  );
  assert.equal(mock.calls.some((c) => c.method === "POST"), false);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM github_pull_requests").get().n, 0);
});

test("openPullRequest handles create race 422 by adopting the winning PR", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  bindGithubTask(store, task);
  const mock = mockGitHub({
    prs: [samplePr({ number: 8, html_url: "https://github.com/acme/site/pull/8", body: "Winning PR prose" })],
    postStatus: 422,
  });
  // Hide the PR on the first list call, then reveal it on the post-422 lookup.
  const originalFetch = mock.fetchImpl;
  let listCalls = 0;
  const fetchImpl = async (url, opts = {}) => {
    if ((opts.method ?? "GET") === "GET" && new URL(String(url)).pathname.endsWith("/pulls")) {
      listCalls++;
      if (listCalls === 1) {
        mock.calls.push({ method: "GET", url: String(url), headers: opts.headers ?? {}, body: null });
        return response(200, []);
      }
    }
    return originalFetch(url, opts);
  };
  const result = await openPullRequest({
    store, itemId: task.id, args: { body: "Details" }, state: { token: "gho_t" }, fetchImpl, now: () => 300,
  });
  assert.equal(result.number, 8);
  assert.equal(result.created, false);
  assert.equal(result.updated, false);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM github_pull_requests WHERE number=8").get().n, 1);
  assert.equal(store.artifact.listFor(task.id).length, 1);
});

test("openPullRequest refuses non-in_progress tasks without an attached artifact", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  bindGithubTask(store, task);
  store.task.update(task.id, { status: "done" });
  const mock = mockGitHub();
  await assert.rejects(
    () => openPullRequest({ store, itemId: task.id, args: {}, state: { token: "gho_t" }, fetchImpl: mock.fetchImpl }),
    /not in_progress/,
  );
});

test("openPullRequest retries once after a 401 rotates the token via refreshAuth", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  bindGithubTask(store, task);
  const mock = mockGitHub();
  let first = true;
  const fetchImpl = async (url, opts = {}) => {
    if (first) {
      first = false;
      assert.equal(opts.headers.authorization, "Bearer gho_old");
      return response(401, { message: "Bad credentials" });
    }
    assert.equal(opts.headers.authorization, "Bearer gho_fresh");
    return mock.fetchImpl(url, opts);
  };
  let refreshes = 0;
  const result = await openPullRequest({
    store, itemId: task.id, args: { body: "Details" }, state: { token: "gho_old" }, fetchImpl,
    now: () => 300,
    refreshAuth: async () => { refreshes++; return { connected: true, token: "gho_fresh" }; },
  });
  assert.equal(refreshes, 1);
  assert.equal(result.created, true);
  assert.equal(result.number, 42);
});

test("GitHub 401 during pr_open invalidates the stored token and disables the plugin", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_t", accountLogin: "acme", keyInfo });
  const { task } = seedTask(store);
  bindGithubTask(store, task);
  const state = evaluateCredentials({ store, env: process.env });
  assert.equal(state.connected, true);
  const mock = mockGitHub({ refStatus: 401 });
  await assert.rejects(
    () => openPullRequest({ store, itemId: task.id, args: { body: "Details" }, state, fetchImpl: mock.fetchImpl, now: () => 9000 }),
    (err) => err.code === "plugin_disabled" && err.reason === "token_rejected" && /plugin disabled: token_rejected/.test(err.message),
  );
  const after = evaluateCredentials({ store, env: process.env });
  assert.equal(after.disabled, true);
  assert.equal(after.reason, "token_rejected");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM github_pull_requests").get().n, 0);
});

test("openPullRequest rejects non-GitHub bindings and marker args", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  await assert.rejects(
    () => openPullRequest({ store, itemId: task.id, args: { body: "Backlog: bad" }, state: { token: "t" }, fetchImpl: async () => { throw new Error("no"); } }),
    /must not contain reserved/,
  );
  store.repo.bind({ itemId: task.id, remote: "https://gitlab.com/acme/site.git", base: "main" });
  await assert.rejects(
    () => openPullRequest({ store, itemId: task.id, args: {}, state: { token: "t" }, fetchImpl: async () => { throw new Error("no"); } }),
    /only github.com is supported/,
  );
});
