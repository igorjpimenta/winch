import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { runGithubCommand } from "../../../../../../plugins/server/github/winch/cli.js";
import { acquireLease } from "../../../../../../plugins/server/github/winch/poll.js";
import { HOST, parseTokenKey, readTokenRow, writeTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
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

test("login validates key and client credentials before opening the store", async (t) => {
  let opened = 0;
  const open = () => { opened++; throw new Error("should not open"); };
  const stderr = memoryWriter();
  const codeKey = await runGithubCommand(["login"], {
    env: {}, openStore: open, stdout: memoryWriter(), stderr,
  });
  assert.equal(codeKey, 1);
  assert.match(stderr.toString(), /plugin disabled: token_key_missing/);

  const stderr2 = memoryWriter();
  const codeCreds = await runGithubCommand(["login"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY, WINCH_GITHUB_CLIENT_ID: "bad id" },
    openStore: open,
    stdout: memoryWriter(),
    stderr: stderr2,
  });
  assert.equal(codeCreds, 1);
  assert.match(stderr2.toString(), /WINCH_GITHUB_CLIENT_ID must not contain whitespace/);
  assert.equal(stderr2.toString().includes(TOKEN_KEY), false);

  const stderr3 = memoryWriter();
  const codeRedirect = await runGithubCommand(["login"], {
    env: {
      WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY,
      WINCH_GITHUB_CLIENT_ID: "cid",
      WINCH_GITHUB_CLIENT_SECRET: "super-secret-value",
      WINCH_GITHUB_REDIRECT_URI: "https://evil.example/callback",
    },
    openStore: open,
    stdout: memoryWriter(),
    stderr: stderr3,
  });
  assert.equal(codeRedirect, 1);
  assert.match(stderr3.toString(), /loopback/);
  assert.equal(stderr3.toString().includes("super-secret-value"), false);
  assert.equal(opened, 0);
});

test("login CLI completes the loopback OAuth flow and stores only encrypted credentials", async (t) => {
  const { store } = await makePluginStore(t);
  const port = await freePort();
  const clientSecret = "cli-client-secret-value";
  const accessToken = "gho_cli_access_token";
  const env = {
    WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY,
    WINCH_GITHUB_CLIENT_ID: "cid",
    WINCH_GITHUB_CLIENT_SECRET: clientSecret,
    WINCH_GITHUB_REDIRECT_URI: `http://127.0.0.1:${port}/github/callback`,
  };
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => {
    if (String(url).includes("/login/oauth/access_token")) {
      return response(200, { access_token: accessToken, scope: "repo read:user" });
    }
    if (String(url) === "https://api.github.com/user") {
      return response(200, { login: "octocat" });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  let printed = "";
  let sawUrl;
  const urlPromise = new Promise((resolve) => { sawUrl = resolve; });
  const stdout = {
    write(text) {
      printed += String(text);
      if (printed.includes("state=") && !urlPromise.done) { urlPromise.done = true; sawUrl(); }
    },
  };
  const stderr = memoryWriter();
  const run = runGithubCommand(["login", "--no-open"], {
    env,
    openStore: () => openStore(store),
    stdout,
    stderr,
    pluginInfo: { name: "github", version: PLUGIN_VERSION },
  });
  await urlPromise;
  const authUrl = new URL(printed.match(/https:\/\/github\.com\/login\/oauth\/authorize\S+/)[0]);
  assert.equal(authUrl.searchParams.get("scope"), "repo read:user");
  const callback = await get(`http://127.0.0.1:${port}/github/callback?code=cli-code&state=${authUrl.searchParams.get("state")}`);
  assert.equal(callback.status, 200);
  const code = await run;
  assert.equal(code, 0, stderr.toString());
  assert.match(printed, /Logged in to GitHub as octocat/);
  for (const secret of [accessToken, clientSecret, TOKEN_KEY]) {
    assert.equal(printed.includes(secret), false, secret);
    assert.equal(stderr.toString().includes(secret), false, secret);
  }
  const row = readTokenRow(store);
  assert.equal(row.account_login, "octocat");
  assert.equal(row.invalidated_at, null);
  const stored = JSON.stringify(row);
  assert.equal(stored.includes(accessToken), false);
  assert.equal(stored.includes(TOKEN_KEY), false);
});

test("login CLI defaults to GitHub device flow and stores encrypted credentials", async (t) => {
  const { store } = await makePluginStore(t);
  const accessToken = "gho_device_cli_token";
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, opts) => {
    if (String(url) === "https://github.com/login/device/code") {
      const body = JSON.parse(opts.body);
      assert.equal(body.scope, "repo read:user");
      assert.equal(body.client_id, "178c6fc778ccc68e1d6a");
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
      assert.equal(body.device_code, "device-secret-code");
      assert.equal(body.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
      return response(200, { access_token: accessToken, token_type: "bearer", scope: "repo,read:user" });
    }
    if (String(url) === "https://api.github.com/user") {
      return response(200, { login: "octocat" });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const code = await runGithubCommand(["login", "--no-open"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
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
  const row = readTokenRow(store);
  assert.equal(row.account_login, "octocat");
  assert.equal(JSON.stringify(row).includes(accessToken), false);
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
    WINCH_GITHUB_CLIENT_SECRET: "status-secret-value",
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
      coreVersion: PLUGIN_VERSION,
    },
  });
  assert.equal(code, 0, stderr.toString());
  assert.equal(stderr.toString(), "");
  const data = JSON.parse(stdout.toString());
  assert.equal(data.plugin.name, "github");
  assert.equal(data.plugin.version, PLUGIN_VERSION);
  assert.equal(data.plugin.packageName, "@igorjpimenta/winch-github");
  assert.equal(data.plugin.coreVersion, PLUGIN_VERSION);
  assert.equal(data.version, PLUGIN_VERSION);
  assert.equal(data.host, "github.com");
  assert.equal(data.connected, true);
  assert.equal(data.disabled, false);
  assert.equal(data.reason, null);
  assert.equal(data.accountLogin, "octocat");
  assert.equal(data.keyFingerprint, keyInfo.fingerprint);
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
  for (const secret of ["gho_status_token", TOKEN_KEY, "status-secret-value"]) {
    assert.equal(stdout.toString().includes(secret), false, secret);
  }
});

test("status reports disabled and invalid poll settings; redacts openStore errors", async (t) => {
  const { store } = await makePluginStore(t);
  const stdout = memoryWriter();
  const code = await runGithubCommand(["status"], {
    env: { WINCH_GITHUB_POLL_MS: "-5" },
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
  const secret = "store-error-secret";
  const failed = await runGithubCommand(["status"], {
    env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY, WINCH_GITHUB_CLIENT_SECRET: secret },
    openStore: () => { throw new Error(`cannot open ${secret} with ${TOKEN_KEY}`); },
    stdout: memoryWriter(),
    stderr,
  });
  assert.equal(failed, 1);
  assert.match(stderr.toString(), /^winch: cannot open \[REDACTED\] with \[REDACTED\]\n$/);
  assert.equal(stderr.toString().includes(secret), false);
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
});
