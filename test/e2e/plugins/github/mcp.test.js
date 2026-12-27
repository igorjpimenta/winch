import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateCredentials,
  readTokenRow,
} from "../../../../plugins/server/github/winch/tokens.js";
import {
  API,
  CLIENT_ID,
  HOST,
  TOKEN_KEY,
  TOKEN_URL,
  callTool,
  jsonCall,
  makeEnv,
  okCli,
  readLog,
  seedTask,
  seedToken,
  setup,
  startMcp,
  withStore,
  writeScript,
} from "./_harness.js";

async function seedExpiringTokenStore(home, dbPath) {
  let taskId;
  let initialCipher;
  let seedExpiry;
  let seedRefreshExpiry;
  await withStore(home, dbPath, (store) => {
    const { task } = seedTask(store);
    taskId = task.id;
    store.repo.bind({ itemId: task.id, remote: "https://github.com/acme/site.git", base: "main" });
    seedExpiry = Date.now() + 60_000;
    seedRefreshExpiry = Date.now() + 24 * 60 * 60_000;
    initialCipher = seedToken(store, {
      token: "gho_before_refresh",
      refreshToken: "ghr_before_refresh",
      tokenExpiresAt: seedExpiry,
      refreshTokenExpiresAt: seedRefreshExpiry,
    }).token_ciphertext;
  });
  return { taskId, initialCipher, seedExpiry, seedRefreshExpiry };
}

function refreshScript(dir) {
  return writeScript(dir, [
    {
      method: "POST",
      url: TOKEN_URL,
      bodyMatches: { grant_type: "refresh_token" },
      status: 200,
      body: {
        access_token: "gho_after_refresh",
        token_type: "bearer",
        scope: "repo read:user",
        refresh_token: "ghr_after_refresh",
        expires_in: 28800,
        refresh_token_expires_in: 15724800,
      },
    },
    {
      method: "GET",
      urlStartsWith: `${API}/repos/acme/site/pulls?state=closed`,
      status: 200,
      body: [],
    },
  ]);
}

async function prepareSync(client, taskId, session) {
  return callTool(client, "backlog_capability_prepare", {
    capability: "repo",
    verb: "sync",
    itemId: taskId,
    args: {},
  }, { session });
}

function assertRefreshLog(log) {
  assert.equal(log.length, 2);
  assert.equal(log[0].method, "POST");
  assert.equal(log[0].url, TOKEN_URL);
  assert.deepEqual(log[0].body, {
    client_id: CLIENT_ID,
    grant_type: "refresh_token",
    refresh_token: "ghr_before_refresh",
  });
  assert.equal("client_secret" in log[0].body, false);
  assert.equal(log[1].headers.authorization, "Bearer gho_after_refresh");
}

async function assertRotatedToken(home, dbPath, { initialCipher, seedExpiry, seedRefreshExpiry }) {
  await withStore(home, dbPath, (store) => {
    const row = readTokenRow(store, HOST);
    assert.ok(row);
    assert.notEqual(row.token_ciphertext, initialCipher);
    assert.equal(row.invalidated_at, null);
    const state = evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, host: HOST });
    assert.equal(state.connected, true);
    assert.equal(state.disabled, false);
    assert.equal(state.token, "gho_after_refresh");
    assert.equal(state.refreshToken, "ghr_after_refresh");
    assert.ok(state.tokenExpiresAt > seedExpiry);
    assert.ok(state.refreshTokenExpiresAt > seedRefreshExpiry);
    const serialized = JSON.stringify(row);
    assert.equal(serialized.includes("gho_after_refresh"), false);
    assert.equal(serialized.includes("ghr_after_refresh"), false);
  });
}

async function seedStaleTokenStore(home, dbPath) {
  let taskId;
  await withStore(home, dbPath, (store) => {
    const { task } = seedTask(store);
    taskId = task.id;
    store.repo.bind({ itemId: task.id, remote: "https://github.com/acme/site.git", base: "main" });
    seedToken(store, {
      token: "gho_stale_refresh",
      refreshToken: "ghr_bad_refresh",
      tokenExpiresAt: Date.now() + 60_000,
      refreshTokenExpiresAt: Date.now() + 24 * 60 * 60_000,
      accountLogin: "octocat",
    });
  });
  return taskId;
}

function rejectedRefreshScript(dir) {
  return writeScript(dir, [
    {
      method: "POST",
      url: TOKEN_URL,
      bodyMatches: { grant_type: "refresh_token" },
      status: 400,
      body: { error: "bad_refresh_token", error_description: "The refresh token is not valid" },
    },
  ]);
}

function assertRejectedStatus(status) {
  assert.equal(status.connected, false);
  assert.equal(status.disabled, true);
  assert.equal(status.reason, "refresh_token_rejected");
  assert.equal(typeof status.invalidatedAt, "number");
}

test("MCP preserves capability verb args and rejects undeclared arguments before network", async (t) => {
  const { home, dbPath } = setup(t);
  let taskId;
  await withStore(home, dbPath, (store) => {
    taskId = seedTask(store).task.id;
  });
  const mcp = await startMcp(t, { home, dbPath });
  const bogus = await callTool(mcp.client, "backlog_capability_prepare", {
    capability: "repo",
    verb: "push",
    itemId: taskId,
    args: { bogus: true },
  }, { session: "ses-schema" });
  assert.equal(bogus.isError, true);
  assert.match(bogus.text, /repo: push does not take "bogus"/);

  const wrongType = await callTool(mcp.client, "backlog_capability_prepare", {
    capability: "repo",
    verb: "pr_open",
    itemId: taskId,
    args: { title: 123 },
  }, { session: "ses-schema" });
  assert.equal(wrongType.isError, true);
  assert.match(wrongType.text, /pr_open\.title must be string/);
  await mcp.stop();
});

test("expiring credentials refresh through the OAuth app over MCP and rotate the stored pair", async (t) => {
  const { dir, home, dbPath } = setup(t);
  const { taskId, initialCipher, seedExpiry, seedRefreshExpiry } = await seedExpiringTokenStore(home, dbPath);
  const stub = refreshScript(dir);
  const mcp = await startMcp(t, { home, dbPath, stub });
  const synced = jsonCall(await prepareSync(mcp.client, taskId, "ses-refresh"), "sync");
  assert.equal(synced.skipped, null);

  assertRefreshLog(readLog(stub.log));
  await mcp.stop();

  await assertRotatedToken(home, dbPath, { initialCipher, seedExpiry, seedRefreshExpiry });
});

test("rejected refresh disables only the plugin while capability reads stay available", async (t) => {
  const { dir, home, dbPath } = setup(t);
  const taskId = await seedStaleTokenStore(home, dbPath);
  const stub = rejectedRefreshScript(dir);
  const mcp = await startMcp(t, { home, dbPath, stub });
  const refused = await prepareSync(mcp.client, taskId, "ses-rejected");
  assert.equal(refused.isError, true);
  assert.match(refused.text, /plugin disabled: refresh_token_rejected/);

  const read = jsonCall(await callTool(mcp.client, "backlog_capability_read", {
    name: "repo",
    itemId: taskId,
  }, { session: "ses-rejected" }), "capability read");
  assert.equal(read.data.github.connected, false);
  assert.equal(read.data.github.disabled, true);
  assert.equal(read.data.github.reason, "refresh_token_rejected");
  assert.equal(read.data.key, "github.com/acme/site");
  await mcp.stop();

  const env = makeEnv(home, dbPath);
  const status = okCli(env, ["plugins", "github", "status"]);
  assertRejectedStatus(status);
  const shown = okCli(env, ["capability", "repo", "show", "--item", taskId]);
  assert.equal(shown.data.key, "github.com/acme/site");
  await withStore(home, dbPath, (store) => {
    const row = readTokenRow(store, HOST);
    assert.equal(row.invalidated_reason, "refresh_token_rejected");
  });
});
