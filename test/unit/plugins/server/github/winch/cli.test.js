import { test } from "node:test";
import assert from "node:assert/strict";
import { runGithubCommand } from "../../../../../../plugins/server/github/winch/cli.js";
import { acquireLease } from "../../../../../../plugins/server/github/winch/poll.js";
import { HOST, evaluateCredentials, parseTokenKey, readTokenRow, writeTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import { VERSION as CORE_VERSION } from "../../../../../../src/index.js";
import {
  PLUGIN_VERSION,
  TOKEN_KEY,
  bindGithubTask,
  makePluginStore,
  response,
  seedTask,
  withEnv,
} from "./_helpers.js";

function memoryWriter() {
  const chunks = [];
  return {
    chunks,
    write(text) { chunks.push(String(text)); },
    toString() { return chunks.join(""); },
  };
}

function openStore(store) {
  return { ...store, close() {} };
}

test("unknown subcommands and malformed flags return usage exit codes", async () => {
  const stderr = memoryWriter();
  assert.equal(await runGithubCommand([], { stderr }), 2);
  assert.match(stderr.toString(), /usage: winch plugins github/);
  const stderr2 = memoryWriter();
  assert.equal(await runGithubCommand(["bogus"], { stderr: stderr2 }), 2);
  const stderr3 = memoryWriter();
  assert.equal(await runGithubCommand(["login", "--bogus"], { stderr: stderr3 }), 2);
  const stderr4 = memoryWriter();
  assert.equal(await runGithubCommand(["status", "extra"], { stderr: stderr4 }), 2);
  const stderr5 = memoryWriter();
  assert.equal(await runGithubCommand(["logout", "--bad"], { stderr: stderr5 }), 2);
});

test("login validates the token key before opening the store", async () => {
  let opened = 0;
  const open = () => { opened++; throw new Error("should not open"); };
  const stderr = memoryWriter();
  const codeKey = await runGithubCommand(["login"], {
    env: { WINCH_GITHUB_CUSTODY: "off" }, openStore: open, stdout: memoryWriter(), stderr,
  });
  assert.equal(codeKey, 1);
  assert.match(stderr.toString(), /plugin disabled: token_key_missing/);
  assert.equal(opened, 0);
});

test("login CLI uses GitHub device flow and stores encrypted credentials", async (t) => {
  const { store } = await makePluginStore(t);
  const accessToken = "gho_device_cli_token";
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, opts) => {
    if (String(url) === "https://github.com/login/device/code") {
      const body = JSON.parse(opts.body);
      assert.equal(body.scope, "repo read:user");
      assert.equal(body.client_id, "Ov23lib5oh6nQrYI2HhJ");
      return response(200, {
        device_code: "device-secret-code",
        user_code: "ABCD-EFGH",
        verification_uri: "https://github.com/login/device",
        expires_in: 60,
        interval: 1,
      });
    }
    if (String(url) === "https://github.com/login/oauth/access_token") {
      const body = JSON.parse(opts.body);
      assert.deepEqual(Object.keys(body).sort(), ["client_id", "device_code", "grant_type"]);
      assert.equal(body.device_code, "device-secret-code");
      assert.equal(body.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
      assert.equal(body.client_id, "Ov23lib5oh6nQrYI2HhJ");
      return response(200, {
        access_token: accessToken,
        token_type: "bearer",
        scope: "repo,read:user",
        expires_in: 28800,
        refresh_token: "ghr_cli_refresh_token",
        refresh_token_expires_in: 15897600,
      });
    }
    if (String(url) === "https://api.github.com/user") {
      return response(200, { login: "octocat" });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const code = await runGithubCommand(["login", "--no-open", "--yes"], {
    env: {
      WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY,
      WINCH_GITHUB_CLIENT_ID: "ignored-client-id",
    },
    openStore: () => openStore(store),
    stdout,
    stderr,
    pluginInfo: { name: "github", version: PLUGIN_VERSION },
  });
  assert.equal(code, 0, stderr.toString());
  const printed = stdout.toString();
  assert.match(printed, /https:\/\/github\.com\/login\/device/);
  assert.match(printed, /ABCD-EFGH/);
  assert.match(printed, /Logged in to GitHub as octocat/);
  assert.equal(printed.includes(accessToken), false);
  assert.equal(printed.includes("device-secret-code"), false);
  assert.equal(printed.includes("ghr_cli_refresh_token"), false);
  const row = readTokenRow(store);
  assert.equal(row.account_login, "octocat");
  assert.equal(JSON.stringify(row).includes(accessToken), false);
  assert.equal(JSON.stringify(row).includes("ghr_cli_refresh_token"), false);
  const state = evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } });
  assert.equal(state.connected, true);
  assert.equal(state.refreshToken, "ghr_cli_refresh_token");
  assert.equal(typeof state.tokenExpiresAt, "number");
  assert.equal(typeof state.refreshTokenExpiresAt, "number");
  assert.ok(state.refreshTokenExpiresAt > state.tokenExpiresAt);
});

test("login refuses when a recoverable token is already connected", async (t) => {
  const { store } = await makePluginStore(t);
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_connected_token", accountLogin: "octocat", keyInfo });
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => { throw new Error(`unexpected fetch ${url}`); };
  const code = await runGithubCommand(["login", "--no-open", "--yes"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    openStore: () => openStore(store),
    stdout,
    stderr,
  });
  assert.equal(code, 1, stderr.toString());
  assert.match(stderr.toString(), /already connected to github\.com as octocat/);
  assert.match(stderr.toString(), /logout/);
  assert.equal(stdout.toString().includes("login/device"), false);
});

test("login asks for consent on a terminal and proceeds on yes", async (t) => {
  const { store } = await makePluginStore(t);
  const accessToken = "gho_consent_yes_token";
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let asked = 0;
  globalThis.fetch = async (url, opts) => {
    if (String(url) === "https://github.com/login/device/code") {
      return response(200, {
        device_code: "device-consent-code",
        user_code: "CONSENT1",
        verification_uri: "https://github.com/login/device",
        expires_in: 60,
        interval: 1,
      });
    }
    if (String(url) === "https://github.com/login/oauth/access_token") {
      return response(200, { access_token: accessToken, token_type: "bearer", scope: "repo,read:user" });
    }
    if (String(url) === "https://api.github.com/user") return response(200, { login: "octocat" });
    throw new Error(`unexpected fetch ${url}`);
  };
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const code = await runGithubCommand(["login", "--no-open"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    openStore: () => openStore(store),
    stdout,
    stderr,
    confirm: () => { asked++; return true; },
  });
  assert.equal(code, 0, stderr.toString());
  assert.equal(asked, 1);
  assert.match(stdout.toString(), /Logged in to GitHub as octocat/);
});

test("login consent decline aborts before any GitHub request", async (t) => {
  const { store } = await makePluginStore(t);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => { throw new Error(`unexpected fetch ${url}`); };
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const code = await runGithubCommand(["login", "--no-open"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    openStore: () => openStore(store),
    stdout,
    stderr,
    confirm: () => false,
  });
  assert.equal(code, 1, stderr.toString());
  assert.match(stderr.toString(), /declined — no token issued/);
  assert.equal(stdout.toString().includes("login/device"), false);
});

test("login on a non-interactive stdin refuses without --yes", async (t) => {
  const { store } = await makePluginStore(t);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => { throw new Error(`unexpected fetch ${url}`); };
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const code = await runGithubCommand(["login", "--no-open"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    openStore: () => openStore(store),
    stdout,
    stderr,
  });
  assert.equal(code, 1, stderr.toString());
  assert.match(stderr.toString(), /stdin cannot answer the confirmation/);
  assert.match(stderr.toString(), /--yes/);
  assert.equal(stdout.toString().includes("login/device"), false);
});

test("status reports local credentials, poll config, cursor and lease without secrets", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  bindGithubTask(store, task, { owner: "acme", repo: "site" });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_status_token", accountLogin: "octocat", keyInfo });
  store.db.prepare(`
    INSERT INTO github_sync_cursors(host, owner, repo, cursor_updated_at, last_synced_at, last_error, backoff_until)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(HOST, "acme", "site", 500, 1000, "HTTP 500: boom", null);
  acquireLease({ store, owner: "poller-1", ttlMs: 60_000, at: Date.now() });
  const env = {
    WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY,
    WINCH_GITHUB_POLL_MS: "5000",
  };
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const code = await runGithubCommand(["status"], {
    env,
    openStore: () => openStore(store),
    stdout,
    stderr,
    pluginInfo: {
      name: "github", version: PLUGIN_VERSION, declaredVersion: PLUGIN_VERSION,
      installedVersion: PLUGIN_VERSION, packageName: "@igorjpimenta/winch-github",
      coreVersion: CORE_VERSION,
    },
  });
  assert.equal(code, 0, stderr.toString());
  assert.equal(stderr.toString(), "");
  const data = JSON.parse(stdout.toString());
  assert.equal(data.plugin.name, "github");
  assert.equal(data.plugin.version, PLUGIN_VERSION);
  assert.equal(data.plugin.packageName, "@igorjpimenta/winch-github");
  assert.equal(data.plugin.coreVersion, CORE_VERSION);
  assert.equal(data.version, PLUGIN_VERSION);
  assert.equal(data.host, "github.com");
  assert.equal(data.connected, true);
  assert.equal(data.disabled, false);
  assert.equal(data.reason, null);
  assert.equal(data.accountLogin, "octocat");
  assert.equal(data.keyFingerprint, keyInfo.fingerprint);
  assert.equal(data.tokenExpiresAt, null);
  assert.equal(data.refreshTokenExpiresAt, null);
  assert.equal(data.hasRefreshToken, false);
  assert.equal(data.pollMs, 5000);
  assert.equal(data.poll.intervalMs, 5000);
  assert.equal(data.poll.enabled, true);
  assert.equal(data.poll.lease.owner, "poller-1");
  assert.equal(data.poll.lease.active, true);
  assert.equal(data.lastSyncedAt, 1000);
  assert.equal(data.lastError, "HTTP 500: boom");
  assert.deepEqual(data.repos.map((r) => [r.owner, r.repo, r.repoKey, r.cursorUpdatedAt, r.lastSyncedAt]), [
    ["acme", "site", "github.com/acme/site", 500, 1000],
  ]);
  for (const secret of ["gho_status_token", TOKEN_KEY]) {
    assert.equal(stdout.toString().includes(secret), false, secret);
  }
});

test("status reports expiry metadata without exposing token material", async (t) => {
  const { store } = await makePluginStore(t);
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, {
    token: "gho_status_access_token",
    refreshToken: "ghr_status_refresh_token",
    tokenExpiresAt: 111_000,
    refreshTokenExpiresAt: 222_000,
    accountLogin: "octocat",
    keyInfo,
  });
  const stdout = memoryWriter();
  const code = await runGithubCommand(["status"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    openStore: () => openStore(store),
    stdout,
    stderr: memoryWriter(),
  });
  assert.equal(code, 0);
  const data = JSON.parse(stdout.toString());
  assert.equal(data.connected, true);
  assert.equal(data.tokenExpiresAt, 111_000);
  assert.equal(data.refreshTokenExpiresAt, 222_000);
  assert.equal(data.hasRefreshToken, true);
  for (const secret of ["gho_status_access_token", "ghr_status_refresh_token", TOKEN_KEY]) {
    assert.equal(stdout.toString().includes(secret), false, secret);
  }
});

test("status reports disabled and invalid poll settings; redacts openStore errors", async (t) => {
  const { store } = await makePluginStore(t);
  const stdout = memoryWriter();
  const code = await runGithubCommand(["status"], {
    env: { WINCH_GITHUB_POLL_MS: "-5", WINCH_GITHUB_CUSTODY: "off" },
    openStore: () => openStore(store),
    stdout,
    stderr: memoryWriter(),
  });
  assert.equal(code, 0);
  const data = JSON.parse(stdout.toString());
  assert.equal(data.connected, false);
  assert.equal(data.disabled, true);
  assert.equal(data.reason, "token_key_missing");
  assert.equal(data.accountLogin, null);
  assert.equal(data.keyFingerprint, null);
  assert.equal(data.pollMs, null);
  assert.equal(data.poll.enabled, false);
  assert.equal(data.poll.lease, null);
  assert.equal(data.plugin.name, "github");
  assert.equal(data.plugin.version, PLUGIN_VERSION);

  const stderr = memoryWriter();
  const failed = await runGithubCommand(["status"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    openStore: () => { throw new Error(`cannot open store with ${TOKEN_KEY}`); },
    stdout: memoryWriter(),
    stderr,
  });
  assert.equal(failed, 1);
  assert.match(stderr.toString(), /^winch: cannot open store with \[REDACTED\]\n$/);
  assert.equal(stderr.toString().includes(TOKEN_KEY), false);
});

test("logout deletes the stored token, reports idempotently and refuses other hosts", async (t) => {
  const { store } = await makePluginStore(t);
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_logout", accountLogin: "octocat", keyInfo });

  let opened = 0;
  const otherHostErr = memoryWriter();
  assert.equal(
    await runGithubCommand(["logout", "--host", "ghe.example.com"], {
      env: {}, openStore: () => { opened++; return openStore(store); }, stdout: memoryWriter(), stderr: otherHostErr,
    }),
    1,
  );
  assert.match(otherHostErr.toString(), /unsupported host/);
  assert.equal(opened, 0);

  const stdout = memoryWriter();
  const code = await runGithubCommand(["logout", "--host", "github.com"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    openStore: () => openStore(store),
    stdout,
    stderr: memoryWriter(),
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.toString()), { host: "github.com", loggedOut: true });
  assert.equal(readTokenRow(store), null);

  const stdoutAgain = memoryWriter();
  assert.equal(
    await runGithubCommand(["logout"], {
      env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
      openStore: () => openStore(store),
      stdout: stdoutAgain,
      stderr: memoryWriter(),
    }),
    0,
  );
  assert.deepEqual(JSON.parse(stdoutAgain.toString()), { host: "github.com", loggedOut: false });
  const statusOut = memoryWriter();
  assert.equal(
    await runGithubCommand(["status"], {
      env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
      openStore: () => openStore(store),
      stdout: statusOut,
      stderr: memoryWriter(),
    }),
    0,
  );
  const status = JSON.parse(statusOut.toString());
  assert.equal(status.connected, false);
  assert.equal(status.disabled, true);
  assert.equal(status.reason, "unauthenticated");
});
