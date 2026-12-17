import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DEVICE_CLIENT_ID,
  DEVICE_GRANT_TYPE,
  OAUTH_SCOPE,
  fetchAccountLogin,
  parseDeviceClientId,
  pollDeviceToken,
  requestDeviceCode,
  runDeviceLoginFlow,
} from "../../../../../../plugins/server/github/winch/oauth.js";
import { readTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import { TOKEN_KEY, makePluginStore, response } from "./_helpers.js";

test("device client id defaults to the public GitHub CLI app and accepts an override", () => {
  assert.equal(parseDeviceClientId({}), DEFAULT_DEVICE_CLIENT_ID);
  assert.equal(parseDeviceClientId({ WINCH_GITHUB_CLIENT_ID: "  " }), DEFAULT_DEVICE_CLIENT_ID);
  assert.equal(parseDeviceClientId({ WINCH_GITHUB_CLIENT_ID: "custom-id" }), "custom-id");
  assert.throws(() => parseDeviceClientId({ WINCH_GITHUB_CLIENT_ID: "bad id" }), /must not contain whitespace/);
});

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
  assert.deepEqual(out, { token: "tok-device", scope: "repo", tokenType: null });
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
  const env = { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY };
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
    fetchImpl: async (url) => {
      if (url === "https://github.com/login/device/code") {
        return response(200, {
          device_code: "device-code-123",
          user_code: "ABCD-EFGH",
          verification_uri: "https://github.com/login/device",
          expires_in: 60,
          interval: 5,
        });
      }
      if (url === "https://github.com/login/oauth/access_token") {
        return response(200, { access_token: "gho_device_token" });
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
  assert.equal(text.includes("device-code-123"), false);
  const row = readTokenRow(store);
  assert.equal(row.account_login, "octocat");
  assert.equal(JSON.stringify(row).includes("gho_device_token"), false);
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
