import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fetchAccountLogin,
  parseJsonOrNull,
  parseTokenResponse,
  pollDeviceToken,
  refreshAccessToken,
  requestDeviceCode,
} from "../../../../../../plugins/server/github/winch/oauth-http.js";
import { response, fakeFetch } from "./_helpers.js";

test("parseJsonOrNull parses JSON bodies and maps empty or invalid to null", () => {
  assert.deepEqual(parseJsonOrNull('{"a":1}'), { a: 1 });
  assert.equal(parseJsonOrNull(""), null);
  assert.equal(parseJsonOrNull("not-json"), null);
});

test("requestDeviceCode posts client_id and scope and validates the response", async () => {
  const fetchImpl = fakeFetch(() => response(200, {
    device_code: "dc1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device",
    interval: 3, expires_in: 600, scope: "repo read:user",
  }, { "content-type": "application/json" }));
  const device = await requestDeviceCode({ fetchImpl, clientId: "cid", version: "test" });
  assert.equal(device.deviceCode, "dc1");
  assert.equal(device.userCode, "ABCD-1234");
  assert.equal(device.interval, 3);
  assert.equal(device.expiresIn, 600);
  assert.equal(device.scope, "repo read:user");
  const sent = JSON.parse(fetchImpl.calls[0].opts.body);
  assert.deepEqual(sent, { client_id: "cid", scope: "repo read:user" });
  await assert.rejects(
    () => requestDeviceCode({ fetchImpl: fakeFetch(() => response(200, {})), clientId: "cid" }),
    /incomplete device code response/,
  );
  await assert.rejects(
    () => requestDeviceCode({ fetchImpl: fakeFetch(() => response(200, { error: "slow_down", error_description: "later" })), clientId: "cid" }),
    /slow_down: later/,
  );
});

test("pollDeviceToken waits through authorization_pending and slow_down", async () => {
  const sleeps = [];
  const bodies = [
    { error: "authorization_pending" },
    { error: "slow_down", interval: 7 },
    { access_token: "gho_poll", token_type: "bearer", expires_in: 3600 },
  ];
  let call = 0;
  const fetchImpl = fakeFetch(() => response(200, bodies[call++]));
  const out = await pollDeviceToken({
    fetchImpl,
    clientId: "cid",
    deviceCode: "dc1",
    interval: 2,
    expiresIn: 600,
    version: "test",
    sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    now: () => 0,
  });
  assert.equal(out.token, "gho_poll");
  assert.equal(out.tokenExpiresAt, 3_600_000);
  assert.deepEqual(sleeps, [2000, 2000, 7000]);
  await assert.rejects(
    () => pollDeviceToken({
      fetchImpl: fakeFetch(() => response(200, { error: "access_denied" })),
      clientId: "cid", deviceCode: "dc1", sleep: () => Promise.resolve(), now: () => 0,
    }),
    /GitHub authorization failed: access_denied/,
  );
});

test("fetchAccountLogin returns the login and fails closed on bad responses", async () => {
  assert.equal(
    await fetchAccountLogin({ fetchImpl: fakeFetch(() => response(200, { login: "acme" })), token: "t1", version: "test" }),
    "acme",
  );
  await assert.rejects(
    () => fetchAccountLogin({ fetchImpl: fakeFetch(() => response(401, {})), token: "t1" }),
    /HTTP 401/,
  );
  await assert.rejects(
    () => fetchAccountLogin({ fetchImpl: fakeFetch(() => response(200, { login: "" })), token: "t1" }),
    /no login in response/,
  );
});

test("parseTokenResponse maps expires and refresh fields with truncation", () => {
  const out = parseTokenResponse({
    access_token: "gho_a", refresh_token: "ghr_a", scope: "repo", token_type: "bearer",
    expires_in: 3600.9, refresh_token_expires_in: 1234567.2,
  }, 1000);
  assert.equal(out.token, "gho_a");
  assert.equal(out.tokenExpiresAt, 1000 + 3600 * 1000);
  assert.equal(out.refreshTokenExpiresAt, 1000 + 1234567 * 1000);
  assert.equal(out.tokenType, "bearer");
});

test("refreshAccessToken classifies rejected refreshes with error codes", async () => {
  const ok = await refreshAccessToken({
    fetchImpl: fakeFetch(() => response(200, { access_token: "gho_new", refresh_token: "ghr_new", expires_in: 3600 })),
    refreshToken: "ghr_old",
  });
  assert.equal(ok.token, "gho_new");
  await assert.rejects(
    () => refreshAccessToken({
      fetchImpl: fakeFetch(() => response(200, { error: "bad_refresh_token", error_description: "expired" })),
      refreshToken: "ghr_old",
    }),
    (err) => err.code === "refresh_token_rejected" && /expired/.test(err.message),
  );
  await assert.rejects(
    () => refreshAccessToken({ refreshToken: "" }),
    (err) => err.code === "refresh_token_rejected",
  );
  await assert.rejects(
    () => refreshAccessToken({
      fetchImpl: fakeFetch(() => { throw new Error("boom"); }),
      refreshToken: "ghr_old",
    }),
    (err) => err.code === "refresh_failed" && /boom/.test(err.message),
  );
});
