import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readTokenRow } from "../../../../plugins/server/github/winch/tokens.js";
import {
  API,
  CLIENT_ID,
  DEVICE_URL,
  HOST,
  TOKEN_URL,
  makeEnv,
  okCli,
  readLog,
  runCli,
  seedToken,
  setup,
  withStore,
  writeScript,
} from "./_harness.js";

function approvedDeviceScript(dir) {
  return writeScript(dir, [
    {
      method: "POST",
      url: DEVICE_URL,
      status: 200,
      body: { device_code: "dev-code-e2e", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 1, expires_in: 900 },
    },
    {
      method: "POST",
      url: TOKEN_URL,
      bodyMatches: { grant_type: "urn:ietf:params:oauth:grant-type:device_code" },
      status: 200,
      body: { access_token: "gho_login_secret", token_type: "bearer", scope: "repo read:user", refresh_token: "ghr_login_secret", expires_in: 28800, refresh_token_expires_in: 15724800 },
    },
    { method: "GET", url: `${API}/user`, status: 200, body: { login: "octocat" } },
  ]);
}

function deniedDeviceScript(dir) {
  return writeScript(dir, [
    {
      method: "POST",
      url: DEVICE_URL,
      status: 200,
      body: { device_code: "dev-code-denied", user_code: "DENY-0000", verification_uri: "https://github.com/login/device", interval: 1, expires_in: 900 },
    },
    {
      method: "POST",
      url: TOKEN_URL,
      status: 400,
      body: { error: "access_denied", error_description: "The user denied access" },
    },
  ]);
}

function assertDeviceLog(log) {
  assert.equal(log.length, 3);
  assert.deepEqual(log[0].body, { client_id: CLIENT_ID, scope: "repo read:user" });
  assert.equal("client_secret" in log[0].body, false);
  assert.deepEqual(log[1].body, {
    client_id: CLIENT_ID,
    device_code: "dev-code-e2e",
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  assert.equal("client_secret" in log[1].body, false);
  assert.equal(log[2].headers.authorization, "Bearer gho_login_secret");
}

async function assertTokenRowIsCiphertextOnly(home, dbPath) {
  await withStore(home, dbPath, (store) => {
    const row = readTokenRow(store, HOST);
    assert.ok(row);
    const serialized = JSON.stringify(row);
    assert.equal(serialized.includes("gho_login_secret"), false);
    assert.equal(serialized.includes("ghr_login_secret"), false);
    assert.ok(row.token_ciphertext.length > 100);
  });
}

test("login refuses a missing token key before opening the store or network", (t) => {
  const { dir, home, dbPath } = setup(t);
  const stub = writeScript(dir, []);
  const env = makeEnv(home, dbPath, { WINCH_GITHUB_TOKEN_KEY: undefined });
  const r = runCli(env, ["plugins", "github", "login", "--no-open", "--yes"], { stub });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /plugin disabled: token_key_missing/);
  assert.equal(existsSync(stub.log), false, "no network call before token-key validation");
  assert.equal(existsSync(dbPath), false, "store not opened");
});

test("device login uses the winch app without a secret and stores encrypted refreshable credentials", async (t) => {
  const { dir, home, dbPath } = setup(t);
  const stub = approvedDeviceScript(dir);
  const env = makeEnv(home, dbPath);
  const r = runCli(env, ["plugins", "github", "login", "--no-open", "--yes"], { stub, timeout: 30_000 });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /https:\/\/github\.com\/login\/device/);
  assert.match(r.stdout, /code: ABCD-1234/);
  assert.match(r.stdout, /Logged in to GitHub as octocat\./);
  assert.doesNotMatch(r.stdout + r.stderr, /gho_login_secret|ghr_login_secret/);

  assertDeviceLog(readLog(stub.log));

  const status = okCli(env, ["plugins", "github", "status"]);
  assert.equal(status.connected, true);
  assert.equal(status.disabled, false);
  assert.equal(status.accountLogin, "octocat");
  assert.equal(status.hasRefreshToken, true);
  assert.equal(typeof status.tokenExpiresAt, "number");
  assert.equal(typeof status.refreshTokenExpiresAt, "number");
  assert.match(status.keyFingerprint, /^[0-9a-f]{16}$/);
  assert.doesNotMatch(JSON.stringify(status), /gho_login_secret|ghr_login_secret/);

  await assertTokenRowIsCiphertextOnly(home, dbPath);
});

test("device login denial stores no token and reports access_denied", async (t) => {
  const { dir, home, dbPath } = setup(t);
  const stub = deniedDeviceScript(dir);
  const env = makeEnv(home, dbPath);
  const r = runCli(env, ["plugins", "github", "login", "--no-open", "--yes"], { stub, timeout: 30_000 });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /GitHub authorization failed: access_denied/);
  const status = okCli(env, ["plugins", "github", "status"]);
  assert.equal(status.connected, false);
  assert.equal(status.disabled, true);
  assert.equal(status.reason, "unauthenticated");
  await withStore(home, dbPath, (store) => {
    assert.equal(readTokenRow(store, HOST), null);
  });
});

test("status redacts credentials and logout only removes github.com", async (t) => {
  const { home, dbPath } = setup(t);
  await withStore(home, dbPath, (store) => {
    seedToken(store, { token: "gho_status_secret" });
    seedToken(store, { host: "gitlab.com", token: "glpat_secret", accountLogin: "gitlab-user" });
  });
  const env = makeEnv(home, dbPath);
  const status = okCli(env, ["plugins", "github", "status"]);
  assert.equal(status.connected, true);
  assert.equal(JSON.stringify(status).includes("gho_status_secret"), false);

  const refused = runCli(env, ["plugins", "github", "logout", "--host", "gitlab.com"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /unsupported host .* only github\.com is supported/);

  const loggedOut = okCli(env, ["plugins", "github", "logout"]);
  assert.deepEqual(loggedOut, { host: "github.com", loggedOut: true });
  const after = okCli(env, ["plugins", "github", "status"]);
  assert.equal(after.connected, false);
  assert.equal(after.disabled, true);
  assert.equal(after.reason, "unauthenticated");
  await withStore(home, dbPath, (store) => {
    assert.equal(readTokenRow(store, HOST), null);
    assert.equal(readTokenRow(store, "gitlab.com")?.account_login, "gitlab-user");
  });
});
