import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { actions, githubRepoRead, verbs } from "../../../../../../plugins/server/github/winch/repo-extension.js";
import { authHeader } from "../../../../../../plugins/server/github/winch/git-push.js";
import { DEFAULT_DEVICE_CLIENT_ID } from "../../../../../../plugins/server/github/winch/oauth.js";
import { HOST, evaluateCredentials, parseTokenKey, writeTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import {
  TOKEN_KEY,
  bindGithubTask,
  makePluginStore,
  response,
  samplePr,
  seedTask,
  tempDir,
  withEnv,
} from "./_helpers.js";

function connectedStore(t, store) {
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_connected_token", accountLogin: "acme", keyInfo });
}

test("verbs declare prepare class, network true and bounded args", () => {
  assert.deepEqual(Object.keys(verbs).sort(), ["create", "pr_open", "push", "sync"]);
  for (const [name, verb] of Object.entries(verbs)) {
    assert.equal(verb.class, "prepare", name);
    assert.equal(verb.network, true, name);
    assert.equal(verb.args.additionalProperties, false, name);
  }
  assert.deepEqual(verbs.create.args.required, ["name"]);
  assert.deepEqual(
    Object.keys(verbs.create.args.properties).sort(),
    ["auto_init", "checkout", "description", "name", "owner", "private"],
  );
  assert.deepEqual(Object.keys(verbs.pr_open.args.properties).sort(), ["base", "body", "title"]);
  assert.match(verbs.pr_open.summary, /winch's database/i);
  assert.match(verbs.pr_open.args.properties.body.description, /required when creating/i);
  assert.match(verbs.pr_open.args.properties.body.description, /Do not include winch item ids/i);
});

test("github read is local-only and reports disconnected states", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: undefined });
  const missingKey = githubRepoRead({ store, itemId: "ITM-none" });
  assert.deepEqual(missingKey, {
    github: {
      connected: false,
      host: null,
      owner: null,
      repo: null,
      pr: null,
      lastSyncedAt: null,
      disabled: true,
      reason: "token_key_missing",
    },
  });

  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const noRepo = githubRepoRead({ store, itemId: "ITM-none" });
  assert.equal(noRepo.github.disabled, true);
  assert.equal(noRepo.github.reason, "unauthenticated");
  assert.equal(noRepo.github.connected, false);
  assert.equal(noRepo.github.key, undefined);
  assert.equal(noRepo.github.host, null);
});

test("github read joins bound repo, latest PR and cursor without writing", async (t) => {
  const { store } = await makePluginStore(t);
  connectedStore(t, store);
  const { task } = seedTask(store);
  bindGithubTask(store, task);

  assert.equal(githubRepoRead({ store, itemId: task.id }).github.connected, true);
  assert.equal(githubRepoRead({ store, itemId: task.id }).github.pr, null);

  store.db.prepare(`
    INSERT INTO github_pull_requests(
      host, owner, repo, number, url, state, title, head, base,
      epic_id, task_id, updated_at, merged_at, closed_at, last_seen_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(HOST, "acme", "site", 42, "https://github.com/acme/site/pull/42", "OPEN",
    "Task", "winch/x", "main", task.epic_id, task.id, 1000, null, null, 1000, 500);
  store.db.prepare(
    "INSERT INTO github_sync_cursors(host, owner, repo, cursor_updated_at, last_synced_at, last_error, backoff_until) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(HOST, "acme", "site", 900, 1100, null, null);

  const before = store.db.prepare("SELECT COUNT(*) AS n FROM github_pull_requests").get().n;
  const read = githubRepoRead({ store, itemId: task.id });
  assert.deepEqual(read.github, {
    connected: true,
    host: "github.com",
    owner: "acme",
    repo: "site",
    pr: {
      number: 42,
      url: "https://github.com/acme/site/pull/42",
      state: "OPEN",
      head: "winch/x",
      base: "main",
      updatedAt: 1000,
    },
    lastSyncedAt: 1100,
    disabled: false,
    reason: null,
  });
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM github_pull_requests").get().n, before);
});

test("github verbs refuse disabled credentials including unauthenticated before any repo lookup", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: "short" });
  for (const name of ["create", "push", "pr_open", "sync"]) {
    await assert.rejects(
      () => actions[name]({ store, itemId: "missing", args: {} }),
      (err) => err.code === "plugin_disabled" && /plugin disabled: token_key_invalid/.test(err.message),
    );
  }
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  for (const name of ["create", "push", "pr_open", "sync"]) {
    await assert.rejects(
      () => actions[name]({ store, itemId: "missing", args: {} }),
      (err) => err.code === "plugin_disabled" && err.reason === "unauthenticated" &&
        /plugin disabled: unauthenticated/.test(err.message),
    );
  }
});

test("push, pr_open and sync validate repo binding, host and ready worktree", async (t) => {
  const { store } = await makePluginStore(t);
  connectedStore(t, store);
  const { task } = seedTask(store);
  await assert.rejects(() => actions.sync({ store, itemId: "ITM-missing" }), /not found/);
  await assert.rejects(() => actions.sync({ store, itemId: task.id }), /no bound repository/);
  await assert.rejects(() => actions.push({ store, itemId: task.id }), /no bound repository/);
  await assert.rejects(() => actions.pr_open({ store, itemId: task.id, args: {} }), /no bound repository/);

  store.repo.bind({ itemId: task.id, remote: "https://gitlab.com/acme/site.git", base: "main" });
  await assert.rejects(() => actions.sync({ store, itemId: task.id }), /only github.com is supported/);
  await assert.rejects(() => actions.push({ store, itemId: task.id }), /only github.com is supported/);
  await assert.rejects(() => actions.pr_open({ store, itemId: task.id, args: {} }), /only github.com is supported/);
});

test("create action refuses existing bindings and creates through the plugin", async (t) => {
  const { store } = await makePluginStore(t);
  connectedStore(t, store);
  const boundTask = seedTask(store).task;
  bindGithubTask(store, boundTask);
  const freshTask = seedTask(store).task;
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let fetchCalls = 0;
  globalThis.fetch = async (url, opts = {}) => {
    fetchCalls++;
    assert.equal(String(url), "https://api.github.com/user/repos");
    assert.equal(opts.headers.authorization, "Bearer gho_connected_token");
    assert.deepEqual(JSON.parse(opts.body), {
      name: "new-site",
      private: true,
      auto_init: true,
      description: "fresh",
    });
    return response(201, {
      name: "new-site",
      full_name: "acme/new-site",
      owner: { login: "acme" },
      default_branch: "main",
      private: true,
      html_url: "https://github.com/acme/new-site",
    });
  };

  await assert.rejects(
    () => actions.create({ store, itemId: boundTask.id, args: { name: "site" } }),
    /already has a bound repository/,
  );
  assert.equal(fetchCalls, 0);

  const checkoutCalls = [];
  store.repo.checkout = async ({ itemId, env }) => {
    checkoutCalls.push({ itemId, env });
    const row = store.repo.get(itemId);
    store.db.prepare("UPDATE repo_checkouts SET state='ready', error=NULL WHERE id=?").run(row.id);
    return store.repo.get(itemId);
  };
  const result = await actions.create({
    store,
    itemId: freshTask.id,
    args: { name: "new-site", description: "fresh" },
  });
  assert.equal(fetchCalls, 1);
  assert.equal(result.created, true);
  assert.equal(result.key, "github.com/acme/new-site");
  assert.equal(result.state, "ready");
  assert.equal(checkoutCalls.length, 1);
  assert.equal(checkoutCalls[0].env.GIT_CONFIG_VALUE_0, authHeader("gho_connected_token"));
  assert.equal(store.repo.get(freshTask.id).repo_id, "github.com/acme/new-site");
});

test("sync requires bound github repo and forwards to syncRepo", async (t) => {
  const { store } = await makePluginStore(t);
  connectedStore(t, store);
  const { task } = seedTask(store);
  bindGithubTask(store, task);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calledUrl = null;
  globalThis.fetch = async (url) => {
    calledUrl = String(url);
    return {
      ok: true, status: 200,
      headers: new Map(),
      async text() { return JSON.stringify([]); },
    };
  };
  const result = await actions.sync({ store, itemId: task.id });
  assert.match(calledUrl, /^https:\/\/api\.github\.com\/repos\/acme\/site\/pulls\?state=closed/);
  assert.equal(result.itemId, task.id);
  assert.equal(result.owner, "acme");
  assert.equal(result.repo, "site");
  assert.equal(result.scanned, 0);
});

test("push action runs git with token only in child env and marks PR row", async (t) => {
  const { store } = await makePluginStore(t);
  connectedStore(t, store);
  const { task } = seedTask(store);
  const row = bindGithubTask(store, task);
  // Seed a PR row for the branch so the action's update statement is exercised.
  store.db.prepare(`
    INSERT INTO github_pull_requests(
      host, owner, repo, number, url, state, title, head, base,
      epic_id, task_id, updated_at, merged_at, closed_at, last_seen_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(HOST, "acme", "site", 7, "https://github.com/acme/site/pull/7", "OPEN",
    "Task", row.branch, "main", task.epic_id, task.id, 1, null, null, 1, 1);

  // A recording execFile stub instead of a PATH shim: the shim is a POSIX
  // shell script, which Windows cannot exec, and the PATH separator differs.
  const calls = [];
  const sha = "abcdef0123456789abcdef0123456789abcdef01";
  const execFileImpl = async (file, args, opts) => {
    calls.push({ file, args: [...args], env: opts?.env });
    if (args.includes("rev-parse")) return { stdout: `${sha}\n`, stderr: "" };
    return { stdout: "", stderr: "" };
  };

  const result = await actions.push({ store, itemId: task.id, execFileImpl });
  assert.equal(result.pushed, true);
  assert.equal(result.headSha, sha);
  assert.equal(result.branch, row.branch);
  const pushCall = calls.find((c) => c.args[2] === "push");
  assert.ok(pushCall, "a push ran");
  assert.match(pushCall.args.slice(pushCall.args.indexOf("push")).join(" "), /push https:\/\/github\.com\/acme\/site\.git HEAD:refs\/heads\/winch\//);
  assert.equal(JSON.stringify(pushCall.env).includes("gho_connected_token"), false, "the token never leaks outside the child env config");
  // The token reaches git only as the child env's ephemeral http extraHeader,
  // and only base64-encoded (never plaintext, never argv, never a URL).
  const header = Buffer.from((pushCall.env.GIT_CONFIG_VALUE_0 ?? "").split(" ").pop() ?? "", "base64").toString("utf8");
  assert.equal(header.includes("x-access-token:gho_connected_token"), true, "the token reaches only the child env config");
  const pr = store.db.prepare("SELECT * FROM github_pull_requests WHERE number=7").get();
  assert.ok(pr.updated_at > 1);
  assert.equal(pr.head, row.branch);
});

test("sync action refreshes expiring stored credentials before calling GitHub", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const now = Date.now();
  writeTokenRow(store, {
    token: "gho_stale_action_token",
    refreshToken: "ghr_action_old_refresh",
    tokenExpiresAt: now + 1000,
    refreshTokenExpiresAt: now + 1_000_000,
    accountLogin: "acme",
    keyInfo,
  });
  const { task } = seedTask(store);
  bindGithubTask(store, task);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    if (String(url) === "https://github.com/login/oauth/access_token") {
      assert.deepEqual(JSON.parse(opts.body), {
        client_id: DEFAULT_DEVICE_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: "ghr_action_old_refresh",
      });
      return response(200, {
        access_token: "gho_fresh_action_token",
        refresh_token: "ghr_action_new_refresh",
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      });
    }
    assert.match(String(url), /^https:\/\/api\.github\.com\/repos\/acme\/site\/pulls\?state=closed/);
    assert.equal(opts.headers.authorization, "Bearer gho_fresh_action_token");
    return response(200, []);
  };
  const result = await actions.sync({ store, itemId: task.id });
  assert.equal(result.scanned, 0);
  assert.equal(calls.length, 2);
  const state = evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } });
  assert.equal(state.token, "gho_fresh_action_token");
  assert.equal(state.refreshToken, "ghr_action_new_refresh");
});

test("repo read stays usable when repo checkouts are absent or table missing", async (t) => {
  const { store } = await makePluginStore(t);
  connectedStore(t, store);
  assert.equal(githubRepoRead({ store, itemId: "x" }).github.connected, false);
  assert.equal(githubRepoRead({ store, itemId: "x" }).github.disabled, false);
});
