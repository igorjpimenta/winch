import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_POLL_MS,
  MIN_LEASE_TTL_MS,
  POLL_LEASE_NAME,
  acquireLease,
  leaseTtlMs,
  parsePollMs,
  pollOnce,
  readSyncLease,
  releaseLease,
  startPollTask,
} from "../../../../../../plugins/server/github/winch/poll.js";
import { DEFAULT_DEVICE_CLIENT_ID } from "../../../../../../plugins/server/github/winch/oauth.js";
import {
  HOST,
  evaluateCredentials,
  parseTokenKey,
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await sleep(5);
  }
}

function connect(t, store) {
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_poll_token", accountLogin: "acme", keyInfo });
}

test("parsePollMs defaults to 60000, accepts zero/positive integers and rejects invalid values", () => {
  assert.equal(DEFAULT_POLL_MS, 60_000);
  assert.equal(parsePollMs({}), 60_000);
  assert.equal(parsePollMs({ WINCH_GITHUB_POLL_MS: "" }), 60_000);
  assert.equal(parsePollMs({ WINCH_GITHUB_POLL_MS: "0" }), 0);
  assert.equal(parsePollMs({ WINCH_GITHUB_POLL_MS: "250" }), 250);
  for (const bad of ["-1", "1.5", "abc", " 5", "05", "9007199254740993"]) {
    assert.throws(() => parsePollMs({ WINCH_GITHUB_POLL_MS: bad }), /WINCH_GITHUB_POLL_MS|out of range/, bad);
  }
  assert.equal(leaseTtlMs(1000), MIN_LEASE_TTL_MS);
  assert.equal(leaseTtlMs(120_000), 3 * 120_000);
});

test("lease allows one owner before expiry, refreshes own lease and blocks release by others", async (t) => {
  const { store } = await makePluginStore(t);
  assert.equal(readSyncLease(store), null);
  assert.equal(acquireLease({ store, owner: "a", ttlMs: 1000, at: 100 }), true);
  assert.deepEqual(readSyncLease(store, 500), {
    name: POLL_LEASE_NAME, owner: "a", expiresAt: 1100, updatedAt: 100, active: true,
  });
  assert.equal(acquireLease({ store, owner: "b", ttlMs: 1000, at: 500 }), false);
  assert.equal(acquireLease({ store, owner: "a", ttlMs: 1000, at: 600 }), true);
  assert.equal(readSyncLease(store, 700).expiresAt, 1600);
  assert.equal(readSyncLease(store, 2000).active, false);
  assert.equal(acquireLease({ store, owner: "b", ttlMs: 1000, at: 2000 }), true);
  assert.equal(releaseLease({ store, owner: "a" }), false);
  assert.equal(readSyncLease(store, 2000).owner, "b");
  assert.equal(releaseLease({ store, owner: "b" }), true);
  assert.equal(readSyncLease(store), null);
  assert.equal(releaseLease({ store, owner: "b" }), false);
});

test("pollOnce skips disabled or unauthenticated states without network", async (t) => {
  const { store } = await makePluginStore(t);
  const fetchImpl = fakeFetch(() => { throw new Error("network must not run"); });
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: undefined });
  const disabled = await pollOnce({ store, fetchImpl });
  assert.equal(disabled.skipped, "disabled");
  assert.equal(disabled.reason, "token_key_missing");
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const unauth = await pollOnce({ store, fetchImpl });
  assert.equal(unauth.skipped, "disabled");
  assert.equal(unauth.reason, "unauthenticated");
  assert.equal(fetchImpl.calls.length, 0);
});

test("pollOnce syncs every configured GitHub repo", async (t) => {
  const { store } = await makePluginStore(t);
  connect(t, store);
  const a = seedTask(store);
  const b = seedTask(store);
  bindGithubTask(store, a.task, { owner: "acme", repo: "one" });
  bindGithubTask(store, b.task, { owner: "acme", repo: "two" });
  const fetchImpl = fakeFetch(({ url }) => {
    assert.match(url, /\/repos\/acme\/(one|two)\/pulls\?state=closed/);
    return response(200, []);
  });
  const infos = [];
  const logger = { info: (m) => infos.push(m), warn: (m) => infos.push(m) };
  const result = await pollOnce({
    store, fetchImpl, logger, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, now: () => 1_000_000,
  });
  assert.equal(result.skipped, null);
  assert.equal(result.repos.length, 2);
  assert.deepEqual(result.repos.map((r) => r.repo).sort(), ["one", "two"]);
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(infos.length, 2);
});

function refreshAndPullFetch(counters) {
  return fakeFetch(({ url, opts }) => {
    if (url === "https://github.com/login/oauth/access_token") {
      counters.tokenCalls++;
      const body = JSON.parse(opts.body);
      assert.equal(body.client_id, DEFAULT_DEVICE_CLIENT_ID);
      assert.equal(body.grant_type, "refresh_token");
      assert.equal(body.refresh_token, "ghr_poll_old_refresh");
      return response(200, {
        access_token: "gho_poll_fresh_token", refresh_token: "ghr_poll_new_refresh",
        expires_in: 28800, refresh_token_expires_in: 15897600,
      });
    }
    assert.match(url, /\/repos\/acme\/one\/pulls\?state=closed/);
    counters.pullAuth = opts.headers.authorization;
    return response(200, []);
  });
}

test("pollOnce refreshes expiring credentials before syncing repos", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const now = Date.now();
  writeTokenRow(store, {
    token: "gho_poll_stale_token", refreshToken: "ghr_poll_old_refresh",
    tokenExpiresAt: now + 1000, refreshTokenExpiresAt: now + 1_000_000,
    accountLogin: "acme", keyInfo,
  });
  const a = seedTask(store);
  bindGithubTask(store, a.task, { owner: "acme", repo: "one" });
  const counters = { tokenCalls: 0, pullAuth: null };
  const fetchImpl = refreshAndPullFetch(counters);
  const result = await pollOnce({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, fetchImpl, now: () => Date.now() });
  assert.equal(result.skipped, null);
  assert.equal(result.repos.length, 1);
  assert.equal(counters.tokenCalls, 1);
  assert.equal(counters.pullAuth, "Bearer gho_poll_fresh_token");
  const state = evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } });
  assert.equal(state.refreshToken, "ghr_poll_new_refresh");
});

test("pollOnce reports transient refresh failures without invalidating credentials", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const now = Date.now();
  writeTokenRow(store, {
    token: "gho_poll_stale_token", refreshToken: "ghr_poll_old_refresh",
    tokenExpiresAt: now + 1000, refreshTokenExpiresAt: now + 1_000_000,
    accountLogin: "acme", keyInfo,
  });
  const a = seedTask(store);
  bindGithubTask(store, a.task, { owner: "acme", repo: "one" });
  const fetchImpl = fakeFetch(({ url }) => {
    assert.equal(url, "https://github.com/login/oauth/access_token");
    return response(503, { error: "server_error", error_description: "down" });
  });
  const warns = [];
  const result = await pollOnce({
    store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, fetchImpl, now: () => Date.now(),
    logger: { warn: (message) => warns.push(message) },
  });
  assert.equal(result.skipped, "error");
  assert.equal(result.reason, "refresh_failed");
  assert.deepEqual(result.repos, []);
  assert.match(result.error, /down/);
  assert.equal(warns.length, 1);
  const state = evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } });
  assert.equal(state.connected, true);
  assert.equal(state.disabled, false);
});

test("pollOnce stops on token rejection and reports disabled", async (t) => {
  const { store } = await makePluginStore(t);
  connect(t, store);
  const a = seedTask(store);
  bindGithubTask(store, a.task);
  const fetchImpl = fakeFetch(() => response(401, { message: "Bad credentials" }));
  const result = await pollOnce({
    store, fetchImpl, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, now: () => 5000,
  });
  assert.equal(result.skipped, "disabled");
  assert.equal(result.disabled, true);
  assert.equal(result.reason, "token_rejected");
  assert.equal(result.repos.length, 1);
  assert.equal(result.repos[0].disabled, true);
});

test("startPollTask is inert when WINCH_GITHUB_POLL_MS=0", async (t) => {
  const { store } = await makePluginStore(t);
  connect(t, store);
  const fetchImpl = fakeFetch(() => response(200, []));
  const handle = startPollTask({
    store, env: { WINCH_GITHUB_POLL_MS: "0", WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, fetchImpl, now: () => 1000,
  });
  assert.equal(handle.active, false);
  await handle.stop();
  await sleep(20);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(readSyncLease(store), null);
});

test("startPollTask polls immediately, stops cleanly, releases its lease and is idempotent", async (t) => {
  const { store } = await makePluginStore(t);
  connect(t, store);
  const a = seedTask(store);
  bindGithubTask(store, a.task);
  const fetchImpl = fakeFetch(() => response(200, []));
  const warns = [];
  const handle = startPollTask({
    store,
    env: { WINCH_GITHUB_POLL_MS: "20", WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    fetchImpl,
    now: Date.now,
    logger: { info() {}, warn: (m) => warns.push(m) },
  });
  assert.equal(handle.active, true);
  await waitFor(() => fetchImpl.calls.length >= 1);
  const lease = readSyncLease(store);
  assert.equal(lease.owner, handle.owner);
  assert.equal(lease.active, true);
  const stop1 = handle.stop();
  const stop2 = handle.stop();
  assert.equal(stop1, stop2);
  await stop1;
  const callsAtStop = fetchImpl.calls.length;
  assert.equal(readSyncLease(store), null);
  await sleep(60);
  assert.equal(fetchImpl.calls.length, callsAtStop);
  assert.deepEqual(warns, []);
});

test("startPollTask waits for an in-flight poll before releasing the lease", async (t) => {
  const { store } = await makePluginStore(t);
  connect(t, store);
  const a = seedTask(store);
  bindGithubTask(store, a.task);
  let releaseFetch;
  const gate = new Promise((resolve) => { releaseFetch = resolve; });
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    await gate;
    return response(200, []);
  };
  const handle = startPollTask({
    store, env: { WINCH_GITHUB_POLL_MS: "1000", WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, fetchImpl, now: Date.now,
  });
  await waitFor(() => calls === 1);
  let stopped = false;
  const stopping = handle.stop().then(() => { stopped = true; });
  await sleep(10);
  assert.equal(stopped, false);
  assert.equal(readSyncLease(store).owner, handle.owner);
  releaseFetch();
  await stopping;
  assert.equal(stopped, true);
  assert.equal(readSyncLease(store), null);
});

test("startPollTask aborts with the signal and does not disturb another poller's lease", async (t) => {
  const { store } = await makePluginStore(t);
  connect(t, store);
  const a = seedTask(store);
  bindGithubTask(store, a.task);
  const fetchImpl = fakeFetch(() => response(200, []));
  const controller = new AbortController();
  const handle = startPollTask({
    store, env: { WINCH_GITHUB_POLL_MS: "10", WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY },
    fetchImpl, signal: controller.signal, now: Date.now,
  });
  await waitFor(() => fetchImpl.calls.length >= 1);
  controller.abort();
  await waitFor(() => readSyncLease(store) === null);
  await handle.stop();
  const callsAfterAbort = fetchImpl.calls.length;
  await sleep(30);
  assert.equal(fetchImpl.calls.length, callsAfterAbort);

  // Another live poller owns the lease, so this task never polls or removes it.
  acquireLease({ store, owner: "other-poller", ttlMs: 600_000, at: Date.now() });
  const otherFetch = fakeFetch(() => response(200, []));
  const follower = startPollTask({ store, env: { WINCH_GITHUB_POLL_MS: "10", WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }, fetchImpl: otherFetch, now: Date.now });
  await sleep(30);
  assert.equal(otherFetch.calls.length, 0);
  await follower.stop();
  assert.equal(readSyncLease(store).owner, "other-poller");
});
