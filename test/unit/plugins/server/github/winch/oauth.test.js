import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DEVICE_CLIENT_ID,
  DEVICE_GRANT_TYPE,
  OAUTH_SCOPE,
  REFRESH_GRANT_TYPE,
  TOKEN_URL,
  ensureFreshCredentials,
  fetchAccountLogin,
  pollDeviceToken,
  refreshAccessToken,
  refreshStoredCredentials,
  requestDeviceCode,
  runDeviceLoginFlow,
} from "../../../../../../plugins/server/github/winch/oauth.js";
import {
  HOST,
  acquireRefreshLease,
  evaluateCredentials,
  parseTokenKey,
  readTokenRow,
  writeTokenRow,
} from "../../../../../../plugins/server/github/winch/tokens.js";
import { TOKEN_KEY, makePluginStore, response, withEnv } from "./_helpers.js";

const ENV = { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY };

function seedStoredToken(t, store, {
  token = "gho_old_token",
  refreshToken = "ghr_old_refresh",
  tokenExpiresAt = null,
  refreshTokenExpiresAt = null,
  scope = null,
  tokenType = null,
  accountLogin = "acme",
  at = 1000,
} = {}) {
  withEnv(t, ENV);
  const keyInfo = parseTokenKey(ENV);
  writeTokenRow(store, {
    token,
    refreshToken,
    tokenExpiresAt,
    refreshTokenExpiresAt,
    scope,
    tokenType,
    accountLogin,
    keyInfo,
    at,
  });
  return keyInfo;
}

test("device code request posts the client id and scope and parses the response", async () => {
  const calls = [];
  const out = await requestDeviceCode({
    clientId: "cid",
    version: "1.2.3",
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return response(200, {
        device_code: "dev-code",
        user_code: "ABCD-EFGH",
        verification_uri: "https://github.com/login/device",
        expires_in: 600,
        interval: 5,
      });
    },
  });
  assert.equal(calls[0].url, "https://github.com/login/device/code");
  assert.equal(calls[0].opts.headers["user-agent"], "winch-github/1.2.3");
  assert.deepEqual(JSON.parse(calls[0].opts.body), { client_id: "cid", scope: OAUTH_SCOPE });
  assert.deepEqual(out, {
    deviceCode: "dev-code",
    userCode: "ABCD-EFGH",
    verificationUri: "https://github.com/login/device",
    interval: 5,
    expiresIn: 600,
    scope: null,
  });
  await assert.rejects(
    () => requestDeviceCode({
      clientId: "cid",
      fetchImpl: async () => response(200, { error: "device_flow_disabled" }),
    }),
    /device_flow_disabled/,
  );
  await assert.rejects(
    () => requestDeviceCode({
      clientId: "cid",
      fetchImpl: async () => response(500, { error: "server_error", error_description: "boom" }),
    }),
    /GitHub device login failed: boom/,
  );
  await assert.rejects(
    () => requestDeviceCode({
      clientId: "cid",
      fetchImpl: async () => response(200, { device_code: "d" }),
    }),
    /incomplete device code response/,
  );
});

test("device token polling handles pending, slow_down and token success", async () => {
  const calls = [];
  const waits = [];
  let now = 0;
  const replies = [
    response(200, { error: "authorization_pending" }),
    response(200, { error: "slow_down" }),
    response(200, { access_token: "tok-device", scope: "repo" }),
  ];
  const out = await pollDeviceToken({
    clientId: "cid",
    deviceCode: "dev-code",
    interval: 5,
    expiresIn: 60,
    version: "1.2.3",
    now: () => now,
    sleep: async (ms) => { waits.push(ms); now += ms; },
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return replies.shift();
    },
  });
  assert.deepEqual(out, {
    token: "tok-device",
    scope: "repo",
    tokenType: null,
    refreshToken: null,
    tokenExpiresAt: null,
    refreshTokenExpiresAt: null,
  });
  assert.deepEqual(waits, [5000, 5000, 10000]);
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.grant_type, DEVICE_GRANT_TYPE);
  assert.equal(body.device_code, "dev-code");
  assert.equal(body.client_id, "cid");
  await assert.rejects(
    () => pollDeviceToken({
      clientId: "cid", deviceCode: "dev-code", sleep: async () => {},
      fetchImpl: async () => response(200, { error: "access_denied" }),
    }),
    /access_denied/,
  );
  await assert.rejects(
    () => pollDeviceToken({
      clientId: "cid", deviceCode: "dev-code", sleep: async () => {},
      fetchImpl: async () => response(200, { error: "expired_token" }),
    }),
    /device code expired/,
  );
  let t = 0;
  await assert.rejects(
    () => pollDeviceToken({
      clientId: "cid", deviceCode: "dev-code", interval: 5, expiresIn: 1,
      now: () => t,
      sleep: async (ms) => { t += ms; },
      fetchImpl: async () => response(200, { error: "authorization_pending" }),
    }),
    /timed out: device code expired/,
  );
});

test("runDeviceLoginFlow prints the URL and code and stores the encrypted token", async (t) => {
  const { store } = await makePluginStore(t);
  const env = {
    WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY,
    WINCH_GITHUB_CLIENT_ID: "ignored-client-id",
    WINCH_GITHUB_CLIENT_SECRET: "ignored-client-secret",
  };
  const printed = [];
  const stdout = { write(text) { printed.push(text); } };
  let opened = null;
  const result = await runDeviceLoginFlow({
    store,
    env,
    stdout,
    stderr: { write() {} },
    version: "1.2.3",
    openBrowser: async (url) => { opened = url; },
    sleep: async () => {},
    now: () => 1_000_000,
    fetchImpl: async (url, opts) => {
      if (url === "https://github.com/login/device/code") {
        assert.equal(JSON.parse(opts.body).client_id, DEFAULT_DEVICE_CLIENT_ID);
        return response(200, {
          device_code: "device-code-123",
          user_code: "ABCD-EFGH",
          verification_uri: "https://github.com/login/device",
          expires_in: 60,
          interval: 5,
        });
      }
      if (url === "https://github.com/login/oauth/access_token") {
        return response(200, {
          access_token: "gho_device_token",
          token_type: "bearer",
          scope: "repo read:user",
          expires_in: 28800,
          refresh_token: "ghr_device_refresh",
          refresh_token_expires_in: 15897600,
        });
      }
      if (url === "https://api.github.com/user") {
        return response(200, { login: "octocat" });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.deepEqual(result, { connected: true, accountLogin: "octocat" });
  assert.equal(opened, "https://github.com/login/device");
  const text = printed.join("");
  assert.match(text, /https:\/\/github\.com\/login\/device/);
  assert.match(text, /code: ABCD-EFGH/);
  assert.match(text, /Logged in to GitHub as octocat/);
  assert.equal(text.includes("gho_device_token"), false);
  assert.equal(text.includes("ghr_device_refresh"), false);
  assert.equal(text.includes("device-code-123"), false);
  const row = readTokenRow(store);
  assert.equal(row.account_login, "octocat");
  assert.equal(JSON.stringify(row).includes("gho_device_token"), false);
  assert.equal(JSON.stringify(row).includes("ghr_device_refresh"), false);
  const state = evaluateCredentials({ store, env });
  assert.equal(state.connected, true);
  assert.equal(state.token, "gho_device_token");
  assert.equal(state.refreshToken, "ghr_device_refresh");
  assert.equal(state.tokenExpiresAt, 1_000_000 + 28_800_000);
  assert.equal(state.refreshTokenExpiresAt, 1_000_000 + 15_897_600_000);
  assert.equal(state.scope, "repo read:user");
  assert.equal(state.tokenType, "bearer");
});

test("device login stores the token with null login when account lookup fails", async (t) => {
  const { store } = await makePluginStore(t);
  let stderr = "";
  const result = await runDeviceLoginFlow({
    store,
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    stdout: { write() {} },
    stderr: { write(text) { stderr += text; } },
    sleep: async () => {},
    fetchImpl: async (url) => {
      if (url === "https://github.com/login/device/code") {
        return response(200, {
          device_code: "device-code-2",
          user_code: "ABCD-EFGH",
          verification_uri: "https://github.com/login/device",
          expires_in: 60,
          interval: 5,
        });
      }
      if (url === "https://github.com/login/oauth/access_token") {
        return response(200, { access_token: "gho_tok_2" });
      }
      return response(500, { message: "down" });
    },
  });
  assert.deepEqual(result, { connected: true, accountLogin: null });
  assert.match(stderr, /account lookup failed/);
  assert.equal(stderr.includes("gho_tok_2"), false);
  const row = readTokenRow(store);
  assert.equal(row.account_login, null);
  assert.equal(JSON.stringify(row).includes("gho_tok_2"), false);
});

test("device login refuses a missing token key before hitting the network", async (t) => {
  const { store } = await makePluginStore(t);
  let fetched = 0;
  await assert.rejects(
    () => runDeviceLoginFlow({
      store,
      env: {},
      stdout: { write() {} },
      stderr: { write() {} },
      fetchImpl: async () => { fetched++; throw new Error("should not fetch"); },
    }),
    /plugin disabled: token_key_missing/,
  );
  assert.equal(fetched, 0);
});

test("account lookup reads /user and redacts token-bearing errors", async () => {
  const login = await fetchAccountLogin({
    token: "tok-999",
    fetchImpl: async (url, opts) => {
      assert.equal(url, "https://api.github.com/user");
      assert.equal(opts.headers.authorization, "Bearer tok-999");
      return response(200, { login: "acme" });
    },
  });
  assert.equal(login, "acme");
  await assert.rejects(
    () => fetchAccountLogin({
      token: "tok-999",
      fetchImpl: async () => { throw new Error("dial failed for tok-999"); },
    }),
    (err) => !String(err.message).includes("tok-999") && /\[REDACTED\]/.test(err.message),
  );
});

test("refreshAccessToken posts only client id, grant type and refresh token", async () => {
  const calls = [];
  const out = await refreshAccessToken({
    clientId: "cid",
    refreshToken: "ghr_old_refresh",
    version: "1.2.3",
    now: () => 5000,
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return response(200, {
        access_token: "gho_new_token",
        token_type: "bearer",
        scope: "repo read:user",
        expires_in: 3600,
        refresh_token: "ghr_new_refresh",
        refresh_token_expires_in: 15897600,
      });
    },
  });
  assert.equal(calls[0].url, TOKEN_URL);
  assert.equal(calls[0].opts.headers["user-agent"], "winch-github/1.2.3");
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    client_id: "cid",
    grant_type: REFRESH_GRANT_TYPE,
    refresh_token: "ghr_old_refresh",
  });
  assert.deepEqual(out, {
    token: "gho_new_token",
    scope: "repo read:user",
    tokenType: "bearer",
    refreshToken: "ghr_new_refresh",
    tokenExpiresAt: 5000 + 3_600_000,
    refreshTokenExpiresAt: 5000 + 15_897_600_000,
  });
});

test("refreshAccessToken classifies rejected tokens and redacts transient failures", async () => {
  await assert.rejects(
    () => refreshAccessToken({
      refreshToken: "ghr_secret_old",
      fetchImpl: async () => response(200, {
        error: "bad_refresh_token",
        error_description: "rejected ghr_secret_old",
      }),
    }),
    (err) => err.code === "refresh_token_rejected" &&
      /bad_refresh_token/.test(err.message) &&
      !err.message.includes("ghr_secret_old"),
  );
  await assert.rejects(
    () => refreshAccessToken({
      refreshToken: "ghr_secret_old",
      fetchImpl: async () => response(500, { error: "server_error", error_description: "boom" }),
    }),
    (err) => err.code === "refresh_failed" && /boom/.test(err.message) &&
      !err.message.includes("ghr_secret_old"),
  );
  await assert.rejects(
    () => refreshAccessToken({
      refreshToken: "ghr_secret_old",
      fetchImpl: async () => { throw new Error("dial ghr_secret_old refused"); },
    }),
    (err) => err.code === "refresh_failed" &&
      /\[REDACTED\]/.test(err.message) &&
      !err.message.includes("ghr_secret_old"),
  );
  await assert.rejects(
    () => refreshAccessToken({ refreshToken: "" }),
    (err) => err.code === "refresh_token_rejected",
  );
});

test("ensureFreshCredentials leaves non-expiring or unexpired tokens alone without network", async (t) => {
  const { store } = await makePluginStore(t);
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("no network"); };
  seedStoredToken(t, store, { token: "gho_legacy", refreshToken: null, tokenExpiresAt: null });
  let state = await ensureFreshCredentials({
    store, env: ENV, fetchImpl, now: () => 1_000_000, sleep: async () => {},
  });
  assert.equal(state.connected, true);
  assert.equal(state.token, "gho_legacy");
  assert.equal(calls, 0);

  seedStoredToken(t, store, {
    token: "gho_fresh",
    refreshToken: "ghr_fresh",
    tokenExpiresAt: 2_000_000,
    refreshTokenExpiresAt: 9_000_000,
  });
  state = await ensureFreshCredentials({
    store, env: ENV, fetchImpl, now: () => 1_000_000, skewMs: 60_000, sleep: async () => {},
  });
  assert.equal(state.token, "gho_fresh");
  assert.equal(calls, 0);
});

test("ensureFreshCredentials refreshes expiring tokens and rotates encrypted credentials", async (t) => {
  const { store } = await makePluginStore(t);
  seedStoredToken(t, store, {
    token: "gho_stale_token",
    refreshToken: "ghr_old_refresh",
    tokenExpiresAt: 900_000,
    refreshTokenExpiresAt: 50_000_000,
    scope: "repo read:user",
    tokenType: "bearer",
    accountLogin: "acme",
  });
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url) === TOKEN_URL) {
      return response(200, {
        access_token: "gho_new_token",
        refresh_token: "ghr_new_refresh",
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
        scope: "repo read:user",
        token_type: "bearer",
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const state = await ensureFreshCredentials({
    store, env: ENV, fetchImpl, now: () => 1_000_000, version: "1.2.3", sleep: async () => {},
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(calls[0].opts.body)).sort(), [
    "client_id", "grant_type", "refresh_token",
  ]);
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    client_id: DEFAULT_DEVICE_CLIENT_ID,
    grant_type: REFRESH_GRANT_TYPE,
    refresh_token: "ghr_old_refresh",
  });
  assert.equal(state.connected, true);
  assert.equal(state.token, "gho_new_token");
  assert.equal(state.refreshToken, "ghr_new_refresh");
  assert.equal(state.tokenExpiresAt, 1_000_000 + 28_800_000);
  assert.equal(state.refreshTokenExpiresAt, 1_000_000 + 15_897_600_000);
  assert.equal(state.scope, "repo read:user");
  assert.equal(state.tokenType, "bearer");
  assert.equal(state.row.account_login, "acme");
  const serialized = JSON.stringify(readTokenRow(store));
  for (const secret of ["gho_stale_token", "ghr_old_refresh", "gho_new_token", "ghr_new_refresh"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS n FROM github_poll_leases WHERE name LIKE 'token_refresh:%'").get().n,
    0,
  );
});

test("ensureFreshCredentials invalidates expired tokens without usable refresh credentials", async (t) => {
  const { store } = await makePluginStore(t);
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("no network"); };

  seedStoredToken(t, store, { token: "gho_stale_1", refreshToken: null, tokenExpiresAt: 900_000 });
  let state = await ensureFreshCredentials({
    store, env: ENV, fetchImpl, now: () => 1_000_000, sleep: async () => {},
  });
  assert.equal(state.disabled, true);
  assert.equal(state.reason, "token_expired");
  assert.equal(calls, 0);

  seedStoredToken(t, store, {
    token: "gho_stale_2",
    refreshToken: "ghr_expired",
    tokenExpiresAt: 900_000,
    refreshTokenExpiresAt: 999_999,
  });
  state = await ensureFreshCredentials({
    store, env: ENV, fetchImpl, now: () => 1_000_000, sleep: async () => {},
  });
  assert.equal(state.disabled, true);
  assert.equal(state.reason, "refresh_token_expired");
  assert.equal(calls, 0);
});

test("ensureFreshCredentials invalidates rejected refresh tokens but keeps transient failures retryable", async (t) => {
  const { store } = await makePluginStore(t);
  const stale = {
    token: "gho_stale_token",
    refreshToken: "ghr_old_refresh",
    tokenExpiresAt: 900_000,
    refreshTokenExpiresAt: 50_000_000,
  };
  seedStoredToken(t, store, stale);
  let state = await ensureFreshCredentials({
    store,
    env: ENV,
    now: () => 1_000_000,
    sleep: async () => {},
    fetchImpl: async () => response(200, { error: "bad_refresh_token" }),
  });
  assert.equal(state.disabled, true);
  assert.equal(state.reason, "refresh_token_rejected");

  seedStoredToken(t, store, stale);
  await assert.rejects(
    () => ensureFreshCredentials({
      store,
      env: ENV,
      now: () => 1_000_000,
      sleep: async () => {},
      fetchImpl: async () => response(500, { error: "server_error", error_description: "boom" }),
    }),
    (err) => err.code === "refresh_failed" && /boom/.test(err.message),
  );
  state = evaluateCredentials({ store, env: ENV });
  assert.equal(state.connected, true);
  assert.equal(state.disabled, false);
  assert.equal(state.row.invalidated_at, null);
});

test("ensureFreshCredentials serializes concurrent refreshes to one rotation", async (t) => {
  const { store } = await makePluginStore(t);
  seedStoredToken(t, store, {
    token: "gho_stale_token",
    refreshToken: "ghr_old_refresh",
    tokenExpiresAt: 900_000,
    refreshTokenExpiresAt: 50_000_000,
  });
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetchImpl = async (url, opts) => {
    calls++;
    assert.equal(JSON.parse(opts.body).refresh_token, "ghr_old_refresh");
    await gate;
    return response(200, {
      access_token: "gho_new_token",
      refresh_token: "ghr_new_refresh",
      expires_in: 28800,
      refresh_token_expires_in: 15897600,
    });
  };
  const options = { store, env: ENV, fetchImpl, now: () => 1_000_000, sleep: async () => {} };
  const first = ensureFreshCredentials(options);
  const second = ensureFreshCredentials(options);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.token, "gho_new_token");
  assert.equal(b.token, "gho_new_token");
  assert.equal(a.refreshToken, "ghr_new_refresh");
});

test("refreshStoredCredentials forces rotation after a 401 and leaves legacy tokens alone", async (t) => {
  const { store } = await makePluginStore(t);
  seedStoredToken(t, store, {
    token: "gho_current_token",
    refreshToken: "ghr_old_refresh",
    tokenExpiresAt: 50_000_000,
    refreshTokenExpiresAt: 90_000_000,
  });
  let calls = 0;
  const fetchImpl = async (url, opts) => {
    calls++;
    assert.equal(JSON.parse(opts.body).refresh_token, "ghr_old_refresh");
    return response(200, {
      access_token: "gho_after_401",
      refresh_token: "ghr_new_refresh",
      expires_in: 28800,
      refresh_token_expires_in: 15897600,
    });
  };
  let state = await refreshStoredCredentials({
    store, env: ENV, fetchImpl, now: () => 1_000_000, sleep: async () => {},
  });
  assert.equal(calls, 1);
  assert.equal(state.token, "gho_after_401");
  assert.equal(state.refreshToken, "ghr_new_refresh");

  seedStoredToken(t, store, {
    token: "gho_legacy_no_refresh",
    refreshToken: null,
    tokenExpiresAt: null,
  });
  state = await refreshStoredCredentials({
    store, env: ENV, fetchImpl, now: () => 1_000_000, sleep: async () => {},
  });
  assert.equal(calls, 1);
  assert.equal(state.connected, true);
  assert.equal(state.token, "gho_legacy_no_refresh");
});

test("ensureFreshCredentials waits for an active refresh lease before rotating", async (t) => {
  const { store } = await makePluginStore(t);
  seedStoredToken(t, store, {
    token: "gho_stale_token",
    refreshToken: "ghr_old_refresh",
    tokenExpiresAt: 900_000,
    refreshTokenExpiresAt: 50_000_000,
  });
  let clock = 1_000_000;
  assert.equal(
    acquireRefreshLease({ store, host: HOST, owner: "other-process", ttlMs: 1000, at: clock }),
    true,
  );
  let calls = 0;
  const state = await ensureFreshCredentials({
    store,
    env: ENV,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    waitAttempts: 10,
    waitStepMs: 250,
    fetchImpl: async (url, opts) => {
      calls++;
      assert.equal(JSON.parse(opts.body).refresh_token, "ghr_old_refresh");
      return response(200, {
        access_token: "gho_new_token",
        refresh_token: "ghr_new_refresh",
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      });
    },
  });
  assert.equal(state.token, "gho_new_token");
  assert.equal(state.refreshToken, "ghr_new_refresh");
  assert.equal(calls, 1);
});
