import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitHubRepo, validateCreateArgs } from "../../../../../../plugins/server/github/winch/repo-create.js";
import { authHeader } from "../../../../../../plugins/server/github/winch/git-push.js";
import {
  HOST,
  parseTokenKey,
  readTokenRow,
  writeTokenRow,
} from "../../../../../../plugins/server/github/winch/tokens.js";
import {
  TOKEN_KEY,
  bindGithubTask,
  fakeFetch,
  makePluginStore,
  response,
  seedTask,
  withEnv,
} from "./_helpers.js";

function captureReadyCheckout(store) {
  const calls = [];
  store.repo.checkout = async (opts) => {
    calls.push(opts);
    const row = store.repo.get(opts.itemId);
    store.db.prepare("UPDATE repo_checkouts SET state='ready', error=NULL WHERE id=?").run(row.id);
    return store.repo.get(opts.itemId);
  };
  return calls;
}

function createdRepo(overrides = {}) {
  return {
    name: "new-app",
    full_name: "acme/new-app",
    owner: { login: "acme" },
    default_branch: "main",
    private: true,
    html_url: "https://github.com/acme/new-app",
    ...overrides,
  };
}

function failCheckout(store) {
  store.repo.checkout = async (opts) => {
    const row = store.repo.get(opts.itemId);
    store.db.prepare("UPDATE repo_checkouts SET state='failed', error=? WHERE id=?").run("fatal: clone failed", row.id);
    return store.repo.get(opts.itemId);
  };
}

function assertCheckoutTokenEnv(checkoutEnv, token) {
  assert.equal(checkoutEnv.GIT_CONFIG_COUNT, "2");
  assert.equal(checkoutEnv.GIT_CONFIG_KEY_0, "a.b");
  assert.equal(checkoutEnv.GIT_CONFIG_KEY_1, "http.https://github.com/.extraHeader");
  assert.equal(checkoutEnv.GIT_CONFIG_VALUE_1, authHeader(token));
  assert.equal(checkoutEnv.GIT_TERMINAL_PROMPT, "0");
  assert.equal(JSON.stringify(checkoutEnv).includes(token), false);
}

function assertCreateResult(result, task, store) {
  assert.equal(result.itemId, task.id);
  assert.equal(result.host, HOST);
  assert.equal(result.owner, "acme");
  assert.equal(result.repo, "new-app");
  assert.equal(result.key, "github.com/acme/new-app");
  assert.equal(result.url, "https://github.com/acme/new-app");
  assert.equal(result.private, true);
  assert.equal(result.branch, `winch/${task.id}`);
  assert.equal(result.base, "trunk");
  assert.equal(result.state, "ready");
  assert.equal(result.error, null);
  assert.equal(result.checkedOut, true);
  assert.equal(result.created, true);
  assert.equal(result.path, store.repo.get(task.id).path);
}

function createRepoFetch(token) {
  return fakeFetch(({ url, opts }) => {
    assert.equal(url, "https://api.github.com/user/repos");
    assert.equal(opts.method, "POST");
    assert.equal(opts.headers.authorization, `Bearer ${token}`);
    assert.equal(opts.headers.accept, "application/vnd.github+json");
    assert.deepEqual(JSON.parse(opts.body), {
      name: "new-app", private: true, auto_init: true, description: "New application",
    });
    return response(201, createdRepo({ default_branch: "trunk" }));
  });
}

function orgRepoFetch() {
  return fakeFetch(({ url, opts }) => {
    assert.equal(url, "https://api.github.com/orgs/acme-org/repos");
    assert.deepEqual(JSON.parse(opts.body), { name: "empty-repo", private: false, auto_init: false });
    return response(201, {
      name: "empty-repo",
      full_name: "acme-org/empty-repo",
      owner: { login: "acme-org" },
      default_branch: null,
      private: false,
    });
  });
}

function assertCreateArgThrows() {
  assert.throws(() => validateCreateArgs(null), /args must be an object/);
  assert.throws(() => validateCreateArgs([]), /args must be an object/);
  assert.throws(() => validateCreateArgs({}), /name is required/);
  assert.throws(() => validateCreateArgs({ name: 1 }), /name must be a string/);
  assert.throws(() => validateCreateArgs({ name: "  " }), /name is required/);
  for (const name of [".", "..", "bad name", "acme/site", "-x"]) {
    assert.throws(() => validateCreateArgs({ name }), /invalid repository name/, name);
  }
  assert.throws(() => validateCreateArgs({ name: "site", owner: 1 }), /owner must be a string/);
  for (const owner of ["", "-acme", "acme-org-", "bad owner", "bad/owner"]) {
    assert.throws(() => validateCreateArgs({ name: "site", owner }), /invalid repository owner/, owner);
  }
  assert.throws(() => validateCreateArgs({ name: "site", description: [] }), /description must be a string/);
  assert.throws(() => validateCreateArgs({ name: "site", private: "yes" }), /private must be a boolean/);
  assert.throws(() => validateCreateArgs({ name: "site", auto_init: 1 }), /auto_init must be a boolean/);
  assert.throws(() => validateCreateArgs({ name: "site", checkout: 0 }), /checkout must be a boolean/);
  assert.throws(
    () => validateCreateArgs({ name: "site", auto_init: false, checkout: true }),
    /auto_init must be true when checkout is true/,
  );
}

test("validateCreateArgs applies defaults and rejects unsafe names and flags before network", () => {
  assert.deepEqual(validateCreateArgs({ name: "New-Repo_1.test" }), {
    name: "New-Repo_1.test", owner: null, description: undefined,
    isPrivate: true, autoInit: true, checkout: true,
  });
  assert.deepEqual(validateCreateArgs({
    name: " site ", owner: "acme-org", description: "desc",
    private: false, auto_init: false, checkout: false,
  }), {
    name: "site", owner: "acme-org", description: "desc",
    isPrivate: false, autoInit: false, checkout: false,
  });

  assertCreateArgThrows();
});

test("createGitHubRepo posts to /user/repos, binds the remote and checks out with token env", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  const checkoutCalls = captureReadyCheckout(store);
  const token = "gho_create_secret";
  const fetchImpl = createRepoFetch(token);
  const baseEnv = { PATH: "/bin", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" };

  const result = await createGitHubRepo({
    store, itemId: task.id, args: { name: "new-app", description: "New application" },
    state: { connected: true, token }, env: baseEnv, fetchImpl,
  });

  assert.equal(fetchImpl.calls.length, 1);
  assertCreateResult(result, task, store);

  assert.equal(checkoutCalls.length, 1);
  assert.equal(checkoutCalls[0].itemId, task.id);
  assertCheckoutTokenEnv(checkoutCalls[0].env, token);

  const bound = store.repo.get(task.id);
  assert.equal(bound.repo_id, "github.com/acme/new-app");
  assert.equal(bound.base, "trunk");
  assert.equal(bound.state, "ready");
  assert.equal(store.repo.getRepo("github.com/acme/new-app").url, "https://github.com/acme/new-app.git");
});

test("createGitHubRepo targets /orgs/{owner}/repos and skips checkout when asked", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  const checkoutCalls = captureReadyCheckout(store);
  const fetchImpl = orgRepoFetch();

  const result = await createGitHubRepo({
    store, itemId: task.id,
    args: { name: "empty-repo", owner: "acme-org", private: false, auto_init: false, checkout: false },
    state: { connected: true, token: "gho_org_token" }, fetchImpl,
  });

  assert.equal(result.owner, "acme-org");
  assert.equal(result.repo, "empty-repo");
  assert.equal(result.key, "github.com/acme-org/empty-repo");
  assert.equal(result.url, "https://github.com/acme-org/empty-repo");
  assert.equal(result.private, false);
  assert.equal(result.base, "main");
  assert.equal(result.state, "bound");
  assert.equal(result.checkedOut, false);
  assert.equal(result.error, null);
  assert.equal(checkoutCalls.length, 0);
  assert.equal(store.repo.get(task.id).repo_id, "github.com/acme-org/empty-repo");
  assert.equal(store.repo.get(task.id).state, "bound");
});

test("createGitHubRepo refuses missing items, invalid args and existing bindings before network", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  const other = seedTask(store).task;
  bindGithubTask(store, other);
  const fetchImpl = fakeFetch(() => {
    throw new Error("network must not run");
  });
  const state = { connected: true, token: "gho_t" };

  await assert.rejects(
    () => createGitHubRepo({ store, itemId: null, args: { name: "site" }, state, fetchImpl }),
    /create requires itemId/,
  );
  await assert.rejects(
    () => createGitHubRepo({ store, itemId: "ITM-missing", args: { name: "site" }, state, fetchImpl }),
    /create: not found/,
  );
  await assert.rejects(
    () => createGitHubRepo({ store, itemId: task.id, args: { name: "bad name" }, state, fetchImpl }),
    /invalid repository name/,
  );
  await assert.rejects(
    () => createGitHubRepo({ store, itemId: other.id, args: { name: "site" }, state, fetchImpl }),
    /already has a bound repository/,
  );
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(store.repo.get(task.id), null);
});

test("createGitHubRepo rotates a 401 token once and uses the fresh token for checkout", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  const checkoutCalls = captureReadyCheckout(store);
  const fetchImpl = fakeFetch(({ opts }) => {
    if (fetchImpl.calls.length === 1) {
      assert.equal(opts.headers.authorization, "Bearer gho_old_token");
      return response(401, { message: "Bad credentials" });
    }
    assert.equal(opts.headers.authorization, "Bearer gho_fresh_token");
    return response(201, createdRepo());
  });
  let refreshes = 0;

  const result = await createGitHubRepo({
    store, itemId: task.id, args: { name: "new-app" }, state: { connected: true, token: "gho_old_token" }, fetchImpl,
    refreshAuth: async () => { refreshes++; return { connected: true, disabled: false, token: "gho_fresh_token" }; },
  });

  assert.equal(refreshes, 1);
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(result.state, "ready");
  assert.equal(checkoutCalls.length, 1);
  assert.equal(checkoutCalls[0].env.GIT_CONFIG_VALUE_0, authHeader("gho_fresh_token"));
  assert.notEqual(checkoutCalls[0].env.GIT_CONFIG_VALUE_0, authHeader("gho_old_token"));
});

test("createGitHubRepo invalidates token_rejected after a retried 401", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_rejected", accountLogin: "acme", keyInfo });
  const { task } = seedTask(store);
  captureReadyCheckout(store);
  const fetchImpl = fakeFetch(() => response(401, { message: "Bad credentials" }));
  let refreshes = 0;

  await assert.rejects(
    () => createGitHubRepo({
      store, itemId: task.id, args: { name: "new-app" }, state: { connected: true, token: "gho_rejected" }, fetchImpl,
      now: () => 4321,
      refreshAuth: async () => { refreshes++; return { connected: true, disabled: false, token: "gho_still_bad" }; },
    }),
    (err) => err.code === "plugin_disabled" && err.reason === "token_rejected" &&
      /plugin disabled: token_rejected/.test(err.message),
  );

  assert.equal(refreshes, 1);
  assert.equal(fetchImpl.calls.length, 2);
  const row = readTokenRow(store, HOST);
  assert.equal(row.invalidated_reason, "token_rejected");
  assert.equal(row.invalidated_at, 4321);
  assert.equal(store.repo.get(task.id), null);
});

test("createGitHubRepo surfaces API and network failures without binding or storing a repo", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  const state = { connected: true, token: "gho_t" };

  await assert.rejects(
    () => createGitHubRepo({
      store,
      itemId: task.id,
      args: { name: "new-app" },
      state,
      fetchImpl: fakeFetch(() => response(422, { message: "name already exists on this account" })),
    }),
    /create: GitHub repository create failed: HTTP 422: name already exists on this account/,
  );
  await assert.rejects(
    () => createGitHubRepo({
      store,
      itemId: task.id,
      args: { name: "new-app" },
      state,
      fetchImpl: fakeFetch(() => { throw new Error("dial failed"); }),
    }),
    /create: GitHub repository create failed: network error: dial failed/,
  );
  assert.equal(store.repo.get(task.id), null);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM repos").get().n, 0);
});

test("createGitHubRepo reports a failed checkout and falls back to full_name identity", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  failCheckout(store);

  const result = await createGitHubRepo({
    store, itemId: task.id, args: { name: "new-app" }, state: { connected: true, token: "gho_t" },
    fetchImpl: fakeFetch(() => response(201, { full_name: "acme/new-app", default_branch: "develop" })),
  });

  assert.equal(result.key, "github.com/acme/new-app");
  assert.equal(result.owner, "acme");
  assert.equal(result.repo, "new-app");
  assert.equal(result.base, "develop");
  assert.equal(result.state, "failed");
  assert.equal(result.error, "fatal: clone failed");
  assert.equal(result.checkedOut, false);
  assert.equal(result.created, true);

  const fresh = seedTask(store).task;
  await assert.rejects(
    () => createGitHubRepo({
      store, itemId: fresh.id, args: { name: "mystery" }, state: { connected: true, token: "gho_t" },
      fetchImpl: fakeFetch(() => response(201, {})),
    }),
    /GitHub returned no valid repository identity/,
  );
});
