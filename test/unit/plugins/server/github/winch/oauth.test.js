import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import {
  DEFAULT_DEVICE_CLIENT_ID,
  DEVICE_GRANT_TYPE,
  OAUTH_SCOPE,
  authorizeUrl,
  exchangeCode,
  fetchAccountLogin,
  listenForCallback,
  parseClientCredentials,
  parseDeviceClientId,
  pollDeviceToken,
  requestDeviceCode,
  resolveRedirectUri,
  runDeviceLoginFlow,
  runLoginFlow,
} from "../../../../../../plugins/server/github/winch/oauth.js";
import { evaluateCredentials, parseTokenKey, readTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import { TOKEN_KEY, makePluginStore, response, tempDir, withEnv } from "./_helpers.js";

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    }).on("error", reject);
  });
}

test("redirect URI defaults to loopback /github/callback and refuses unsafe overrides", () => {
  const def = resolveRedirectUri({});
  assert.equal(def.uri, "http://127.0.0.1:38294/github/callback");
  assert.equal(def.port, 38294);
  assert.equal(resolveRedirectUri({ WINCH_GITHUB_REDIRECT_URI: "http://localhost:4000/github/callback" }).bindHost, "127.0.0.1");
  assert.equal(resolveRedirectUri({ WINCH_GITHUB_REDIRECT_URI: "http://[::1]:4000/github/callback" }).bindHost, "::1");
  for (const bad of [
    "https://127.0.0.1:4000/github/callback",
    "http://example.com:4000/github/callback",
    "http://127.0.0.1:4000/other",
    "http://u:p@127.0.0.1:4000/github/callback",
    "http://127.0.0.1:4000/github/callback?x=1",
    "not-a-url",
  ]) {
    assert.throws(() => resolveRedirectUri({ WINCH_GITHUB_REDIRECT_URI: bad }), undefined, bad);
  }
});

test("client credentials are required only with both fields non-empty", () => {
  assert.deepEqual(parseClientCredentials({
    WINCH_GITHUB_CLIENT_ID: "cid",
    WINCH_GITHUB_CLIENT_SECRET: "csecret",
  }), { clientId: "cid", clientSecret: "csecret" });
  assert.throws(() => parseClientCredentials({ WINCH_GITHUB_CLIENT_ID: "cid" }), /CLIENT_SECRET is required/);
  assert.throws(() => parseClientCredentials({ WINCH_GITHUB_CLIENT_SECRET: "csecret" }), /CLIENT_ID is required/);
  assert.throws(() => parseClientCredentials({ WINCH_GITHUB_CLIENT_ID: "a b", WINCH_GITHUB_CLIENT_SECRET: "s" }));
});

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

test("authorize URL carries client id, redirect, scope and state", () => {
  const url = new URL(authorizeUrl({
    clientId: "cid",
    redirectUri: "http://127.0.0.1:38294/github/callback",
    state: "state123",
  }));
  assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), "cid");
  assert.equal(url.searchParams.get("scope"), OAUTH_SCOPE);
  assert.equal(url.searchParams.get("scope"), "repo read:user");
  assert.equal(url.searchParams.get("state"), "state123");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:38294/github/callback");
});

test("callback listener validates path, method and state, then resolves the code", async (t) => {
  const port = await freePort();
  const cb = await listenForCallback({
    host: "127.0.0.1",
    port,
    path: "/github/callback",
    state: "good-state",
    timeoutMs: 5000,
  });
  t.after(async () => { try { await cb.close(); } catch {} });

  assert.equal((await get(`http://127.0.0.1:${port}/other`)).status, 404);
  assert.equal((await get(`http://127.0.0.1:${port}/github/callback?code=x&state=bad`)).status, 400);
  const ok = await get(`http://127.0.0.1:${port}/github/callback?code=the-code&state=good-state`);
  assert.equal(ok.status, 200);
  assert.match(ok.body, /Winch authorized/);
  assert.equal(await cb.result, "the-code");
});

test("callback provider error returns an escaped page and rejects without a code", async (t) => {
  const port = await freePort();
  const cb = await listenForCallback({
    host: "127.0.0.1",
    port,
    path: "/github/callback",
    state: "st",
    timeoutMs: 5000,
  });
  t.after(async () => { try { await cb.close(); } catch {} });
  const res = await get(`http://127.0.0.1:${port}/github/callback?state=st&error=access_denied&error_description=%3Cscript%3Ealert(1)%3C/script%3E`);
  assert.equal(res.status, 400);
  assert.equal(res.body.includes("<script>alert(1)</script>"), false);
  assert.match(res.body, /&lt;script&gt;/);
  await assert.rejects(cb.result, /access_denied/);
});

test("a busy loopback port rejects login binding", async (t) => {
  const port = await freePort();
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(port, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  await assert.rejects(
    listenForCallback({ host: "127.0.0.1", port, path: "/github/callback", state: "s", timeoutMs: 1000 }),
    /EADDRINUSE|listen/,
  );
});

test("code exchange posts the secret in the body and resolves the token", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return response(200, { access_token: "tok-123", scope: "repo", token_type: "bearer" });
  };
  const out = await exchangeCode({
    fetchImpl,
    clientId: "cid",
    clientSecret: "s3cr3t-value",
    code: "code-1",
    redirectUri: "http://127.0.0.1:38294/github/callback",
    version: "1.2.3",
  });
  assert.equal(out.token, "tok-123");
  assert.equal(calls[0].opts.method, "POST");
  assert.equal(calls[0].url, "https://github.com/login/oauth/access_token");
  assert.equal(calls[0].opts.headers["user-agent"], "winch-github/1.2.3");
  assert.equal(calls[0].url.includes("s3cr3t-value"), false);
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    client_id: "cid",
    client_secret: "s3cr3t-value",
    code: "code-1",
    redirect_uri: "http://127.0.0.1:38294/github/callback",
  });
  await assert.rejects(
    () => exchangeCode({
      fetchImpl: async () => response(200, { error: "bad_verification_code", error_description: "nope" }),
      clientId: "cid", clientSecret: "s3cr3t-value", code: "code-abc", redirectUri: "x",
    }),
    /bad_verification_code/,
  );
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

test("runLoginFlow stores the encrypted token and account login without printing secrets", async (t) => {
  const { store } = await makePluginStore(t);
  const port = await freePort();
  const env = {
    WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY,
    WINCH_GITHUB_CLIENT_ID: "cid",
    WINCH_GITHUB_CLIENT_SECRET: "client-secret-xyz",
    WINCH_GITHUB_REDIRECT_URI: `http://127.0.0.1:${port}/github/callback`,
  };
  let printed = "";
  let resolvePrinted;
  const printedPromise = new Promise((resolve) => { resolvePrinted = resolve; });
  const stdout = { write(text) { printed += text; if (printed.includes("state=")) resolvePrinted(); } };
  let stderr = "";
  const fetchImpl = async (url, opts) => {
    if (url.includes("/login/oauth/access_token")) {
      return response(200, { access_token: "gho_login_token", scope: "repo read:user" });
    }
    if (url === "https://api.github.com/user") {
      assert.equal(opts.headers.authorization, "Bearer gho_login_token");
      return response(200, { login: "octocat" });
    }
    throw new Error(`unexpected ${url}`);
  };
  const flow = runLoginFlow({
    store, env, stdout, stderr: { write(t) { stderr += t; } },
    fetchImpl,
    openBrowser: async () => {},
    version: "1.2.3",
  });
  await printedPromise;
  const authUrl = new URL(printed.match(/https:\/\/github\.com\/login\/oauth\/authorize\S+/)[0]);
  const state = authUrl.searchParams.get("state");
  assert.ok(state.length >= 20);
  assert.equal(printed.includes("client-secret-xyz"), false);
  await get(`http://127.0.0.1:${port}/github/callback?code=code-xyz&state=${state}`);
  const result = await flow;
  assert.deepEqual(result, { connected: true, accountLogin: "octocat" });
  assert.match(printed, /Logged in to GitHub as octocat/);
  assert.equal(printed.includes("gho_login_token"), false);
  assert.equal(stderr.includes("client-secret-xyz"), false);
  const row = readTokenRow(store);
  assert.equal(row.account_login, "octocat");
  assert.equal(JSON.stringify(row).includes("gho_login_token"), false);
  const stateNow = evaluateCredentials({ store, env });
  assert.equal(stateNow.connected, true);
  assert.equal(stateNow.token, "gho_login_token");
  assert.equal(assertUsableNoThrow(stateNow), true);
});

function assertUsableNoThrow(state) {
  return state.connected && !state.disabled;
}

test("account lookup failure still stores the token with null login", async (t) => {
  const { store } = await makePluginStore(t);
  const port = await freePort();
  const env = {
    WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY,
    WINCH_GITHUB_CLIENT_ID: "cid",
    WINCH_GITHUB_CLIENT_SECRET: "sec",
    WINCH_GITHUB_REDIRECT_URI: `http://127.0.0.1:${port}/github/callback`,
  };
  let printed = "";
  let donePrint;
  const printedPromise = new Promise((resolve) => { donePrint = resolve; });
  let stderr = "";
  const flow = runLoginFlow({
    store, env,
    stdout: { write(t) { printed += t; if (printed.includes("state=")) donePrint(); } },
    stderr: { write(t) { stderr += t; } },
    fetchImpl: async (url) => {
      if (url.includes("/login/oauth/access_token")) return response(200, { access_token: "gho_tok_2" });
      return response(500, { message: "down" });
    },
    openBrowser: async () => {},
  });
  await printedPromise;
  const authUrl = new URL(printed.match(/https:\/\/github\.com\/login\/oauth\/authorize\S+/)[0]);
  await get(`http://127.0.0.1:${port}/github/callback?code=c2&state=${authUrl.searchParams.get("state")}`);
  const result = await flow;
  assert.equal(result.accountLogin, null);
  assert.match(stderr, /account lookup failed/);
  const row = readTokenRow(store);
  assert.equal(row.account_login, null);
  assert.equal(JSON.stringify(row).includes("gho_tok_2"), false);
});

test("login refuses invalid key before binding a listener", async (t) => {
  const { store } = await makePluginStore(t);
  await assert.rejects(
    () => runLoginFlow({
      store,
      env: { WINCH_GITHUB_CLIENT_ID: "cid", WINCH_GITHUB_CLIENT_SECRET: "sec" },
      stdout: { write() {} },
      stderr: { write() {} },
    }),
    /plugin disabled: token_key_missing/,
  );
});
