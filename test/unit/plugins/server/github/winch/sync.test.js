import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MAX_PAGES,
  OVERLAP_MS,
  applyPrOutcome,
  backoffMsFromHeaders,
  emptyOutcomes,
  listGitHubRepos,
  syncRepo,
} from "../../../../../../plugins/server/github/winch/sync.js";
import { HOST, evaluateCredentials, parseTokenKey, writeTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import { attachArtifact } from "../../../../../../plugins/server/github/winch/core.js";
import {
  TOKEN_KEY,
  fakeFetch,
  makePluginStore,
  response,
  samplePr,
  seedTask,
  withEnv,
} from "./_helpers.js";

const BASE = Date.parse("2026-12-16T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

function seedCursor(store, { host = HOST, owner = "acme", repo = "site", cursor = null, synced = null, error = null, backoff = null } = {}) {
  store.db.prepare(`
    INSERT INTO github_sync_cursors(host, owner, repo, cursor_updated_at, last_synced_at, last_error, backoff_until)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(host, owner, repo) DO UPDATE SET
      cursor_updated_at=excluded.cursor_updated_at,
      last_synced_at=excluded.last_synced_at,
      last_error=excluded.last_error,
      backoff_until=excluded.backoff_until
  `).run(host, owner, repo, cursor, synced, error, backoff);
}

function pageFetch(handler) {
  return fakeFetch(({ url, opts }) => {
    if (handler) return handler({ url, opts });
    return response(200, []);
  });
}

function prLink(store, number) {
  return store.db.prepare("SELECT epic_id, task_id FROM github_pull_requests WHERE number=?").get(number);
}

function closedPrPage() {
  return [
    samplePr({
      number: 1, state: "closed", merged_at: iso(BASE + 1000), updated_at: iso(BASE + 1000),
      body: "Merged PR prose",
    }),
    samplePr({
      number: 2, state: "closed", merged_at: null, closed_at: iso(BASE + 500),
      updated_at: iso(BASE + 500),
      body: "Closed PR prose",
    }),
  ];
}

function assertFirstScan(out, store, a, b) {
  assert.equal(out.scanned, 2);
  assert.equal(out.upserted, 2);
  assert.equal(out.outcomes.merged, 1);
  assert.equal(out.outcomes.closed, 1);
  assert.equal(out.cursorUpdatedAt, BASE + 1000);
  assert.equal(out.lastSyncedAt, BASE);
  assert.equal(store.task.get(a.task.id).status, "done");
  assert.equal(store.task.get(b.task.id).status, "ready");
  const cursor = store.db.prepare("SELECT * FROM github_sync_cursors WHERE host=? AND owner=? AND repo=?").get(HOST, "acme", "site");
  assert.equal(cursor.cursor_updated_at, BASE + 1000);
  assert.equal(cursor.last_synced_at, BASE);
  assert.equal(cursor.last_error, null);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM github_pull_requests").get().n, 2);
  const linkedA = prLink(store, 1);
  const linkedB = prLink(store, 2);
  assert.deepEqual(linkedA, { epic_id: a.task.epic_id, task_id: a.task.id });
  assert.deepEqual(linkedB, { epic_id: b.task.epic_id, task_id: b.task.id });
  return { linkedA, linkedB };
}

function assertCursorBackoff(store, cursorUpdatedAt, backoffUntil, lastError) {
  const cursor = store.db.prepare("SELECT * FROM github_sync_cursors WHERE owner='acme'").get();
  assert.equal(cursor.cursor_updated_at, cursorUpdatedAt);
  assert.equal(cursor.backoff_until, backoffUntil);
  assert.equal(cursor.last_error, lastError);
}

function resetCursor(store, cursor, synced) {
  store.db.prepare("DELETE FROM github_sync_cursors").run();
  seedCursor(store, { cursor, synced });
}

function assertRateLimited(result, at, cursorUpdatedAt, lastSyncedAt) {
  assert.equal(result.skipped, "rate_limited");
  assert.equal(result.backoffUntil, at + 5000);
  assert.equal(result.cursorUpdatedAt, cursorUpdatedAt);
  assert.equal(result.lastSyncedAt, lastSyncedAt);
}

function seedPrLink(store, number, { epicId = null, taskId = null } = {}) {
  store.db.prepare(`
    INSERT INTO github_pull_requests(
      host, owner, repo, number, url, state, title, head, base,
      epic_id, task_id, updated_at, merged_at, closed_at, last_seen_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    HOST, "acme", "site", number, `https://github.com/acme/site/pull/${number}`, "OPEN",
    "Task", "winch/x", "main", epicId, taskId, 1, null, null, 1, 1,
  );
}

test("backoff headers parse Retry-After seconds, HTTP dates and rate limit reset", () => {
  assert.equal(backoffMsFromHeaders(new Map([["retry-after", "2"]]), 0), 2000);
  assert.equal(backoffMsFromHeaders({ "Retry-After": "1.5" }, 0), 1500);
  assert.equal(backoffMsFromHeaders(new Map([["retry-after", new Date(5000).toUTCString()]]), 0), 5000);
  assert.equal(backoffMsFromHeaders(new Map([["retry-after", new Date(1000).toUTCString()]]), 5000), 0);
  assert.equal(backoffMsFromHeaders(new Map([["x-ratelimit-reset", "10"]]), 4000), 7000);
  assert.equal(backoffMsFromHeaders({ "X-RateLimit-Reset": "1" }, 100000), 1000);
  assert.equal(backoffMsFromHeaders(new Map([["retry-after", "not-a-date"]]), 0), null);
  assert.equal(backoffMsFromHeaders(null, 0), null);
});

test("listGitHubRepos returns only github.com repo rows", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  store.repo.bind({ itemId: task.id, remote: "https://github.com/acme/site.git", base: "main" });
  store.repo.remoteAdd({ remote: "https://gitlab.com/acme/other.git" });
  assert.deepEqual(listGitHubRepos(store), [
    { host: "github.com", owner: "acme", repo: "site", key: "github.com/acme/site" },
  ]);
});

test("applyPrOutcome closes merged task and its HITL child once and adds the PR artifact", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  const url = "https://github.com/acme/site/pull/42";
  attachArtifact(store, { itemId: task.id, kind: "pr", uri: url, label: "PR #42" });
  const child = store.item.byChild(task.story_id, `hitl:pr:${url}`, 0);
  assert.ok(child);
  const row = {
    host: HOST, owner: "acme", repo: "site", number: 42, url, state: "MERGED",
    title: "Task", head: "winch/x", base: "main", epic_id: task.epic_id, task_id: task.id,
  };
  const first = applyPrOutcome(store, row);
  assert.equal(first.merged, 1);
  assert.equal(first.hitlClosed, 1);
  assert.equal(first.doneTasks.includes(child.id), true);
  assert.equal(first.doneTasks.includes(task.id), true);
  assert.equal(store.task.get(child.id).status, "done");
  assert.equal(store.task.get(task.id).status, "done");
  assert.match(store.task.get(task.id).result_summary, /merged via PR #42/);
  assert.equal(store.artifact.listFor(task.id).length, 1);
  const second = applyPrOutcome(store, row);
  assert.equal(second.merged, 0);
  assert.deepEqual(second.doneTasks, []);
  assert.equal(store.artifact.listFor(task.id).length, 1);
});

test("applyPrOutcome reopens closed unmerged tasks and dissolves blocked gates", async (t) => {
  const { store } = await makePluginStore(t);
  const { task } = seedTask(store);
  store.task.update(task.id, { status: "blocked", gateType: "manual", assigned: "builder" });
  const out = applyPrOutcome(store, {
    host: HOST, owner: "acme", repo: "site", number: 9,
    url: "https://github.com/acme/site/pull/9", state: "CLOSED",
    epic_id: task.epic_id, task_id: task.id,
  });
  assert.equal(out.closed, 1);
  assert.deepEqual(out.reopenedTasks, [task.id]);
  const after = store.task.get(task.id);
  assert.equal(after.status, "ready");
  assert.match(String(store.event.listFor(task.id).at(-1)?.note ?? ""), /gate dissolved/);
});

test("applyPrOutcome skips mismatch, open and unknown states", async (t) => {
  const { store } = await makePluginStore(t);
  const { task, epic } = seedTask(store);
  const other = store.epic.create({ title: "Other", status: "in_progress" });
  const mismatch = applyPrOutcome(store, {
    number: 1, state: "MERGED", epic_id: other.id, task_id: task.id,
  });
  assert.deepEqual(mismatch.skipped, ["pr#1:task-epic-mismatch"]);
  assert.equal(mismatch.merged, 0);
  assert.equal(applyPrOutcome(store, { number: 2, state: "OPEN", epic_id: epic.id, task_id: task.id }).skipped[0], "pr#2:OPEN");
  assert.equal(applyPrOutcome(store, { number: 3, state: "WEIRD", epic_id: epic.id, task_id: task.id }).skipped[0], "pr#3:WEIRD");
  assert.deepEqual(applyPrOutcome(store, { number: 4, state: "MERGED" }), emptyOutcomes());
  assert.deepEqual(
    applyPrOutcome(store, {
      number: 5, state: "MERGED", body: `Backlog: ${epic.id}\nBacklog-Task: ${task.id}`,
    }),
    emptyOutcomes(),
    "PR bodies never supply task links",
  );
});

test("syncRepo without token or within backoff skips network", async (t) => {
  const { store } = await makePluginStore(t);
  const fetchImpl = pageFetch(() => { throw new Error("no network"); });
  const unauth = await syncRepo({ store, owner: "acme", repo: "site", token: null, fetchImpl, now: () => BASE });
  assert.equal(unauth.skipped, "disabled");
  assert.equal(unauth.reason, "unauthenticated");
  assert.equal(unauth.disabled, true);
  seedCursor(store, { cursor: 100, synced: 200, backoff: BASE + 5000 });
  const backoff = await syncRepo({ store, owner: "acme", repo: "site", token: "t", fetchImpl, now: () => BASE });
  assert.equal(backoff.skipped, "backoff");
  assert.equal(backoff.backoffUntil, BASE + 5000);
  assert.equal(backoff.cursorUpdatedAt, 100);
  assert.equal(fetchImpl.calls.length, 0);
});

test("syncRepo fetches closed PRs once initially, preserves database links, applies outcomes and persists cursor", async (t) => {
  const { store } = await makePluginStore(t);
  const a = seedTask(store);
  const b = seedTask(store);
  seedPrLink(store, 1, { epicId: a.task.epic_id, taskId: a.task.id });
  seedPrLink(store, 2, { epicId: b.task.epic_id, taskId: b.task.id });
  const page = closedPrPage();
  const fetchImpl = pageFetch(({ url, opts }) => {
    assert.match(url, /\/repos\/acme\/site\/pulls\?state=closed&sort=updated&direction=desc&per_page=100&page=1$/);
    assert.equal(opts.headers.authorization, "Bearer gho_t");
    return response(200, page);
  });
  const out = await syncRepo({
    store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => BASE,
  });
  const { linkedA, linkedB } = assertFirstScan(out, store, a, b);

  // A repeat scan is idempotent: no duplicate closures, state changes or lost links.
  const again = await syncRepo({ store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => BASE + 100 });
  assert.equal(again.scanned, 2);
  assert.equal(again.outcomes.merged, 0);
  assert.equal(again.outcomes.closed, 0);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM github_pull_requests").get().n, 2);
  assert.deepEqual(prLink(store, 1), linkedA);
  assert.deepEqual(prLink(store, 2), linkedB);
});

test("syncRepo paginates over the cursor overlap and stops at older rows", async (t) => {
  const { store } = await makePluginStore(t);
  const oldCursor = BASE;
  seedCursor(store, { cursor: oldCursor, synced: oldCursor - 1000 });
  const pageOne = Array.from({ length: 100 }, (_, i) => samplePr({
    number: 1000 + i,
    state: "closed",
    updated_at: iso(BASE + 120_000 + i * 1000),
  }));
  const pageTwo = [
    samplePr({ number: 2001, state: "closed", updated_at: iso(BASE + 130_000) }),
    samplePr({ number: 2002, state: "closed", updated_at: iso(BASE - OVERLAP_MS - 1000) }),
  ];
  const fetchImpl = pageFetch(({ url }) => {
    const page = Number(new URL(url).searchParams.get("page"));
    return response(200, page === 1 ? pageOne : pageTwo);
  });
  const out = await syncRepo({
    store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => BASE + 1_000_000,
  });
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(out.scanned, 101);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM github_pull_requests").get().n, 101);
  assert.equal(store.db.prepare("SELECT 1 FROM github_pull_requests WHERE number=2002").get(), undefined);
  assert.equal(out.cursorUpdatedAt, BASE + 120_000 + 99_000);
});

test("syncRepo honors WINCH_GITHUB_SYNC_MAX_PAGES and maxPages override", async (t) => {
  withEnv(t, { WINCH_GITHUB_SYNC_MAX_PAGES: "1" });
  const { store } = await makePluginStore(t);
  seedCursor(store, { cursor: BASE, synced: BASE });
  const pageOne = Array.from({ length: 100 }, (_, i) => samplePr({
    number: 3000 + i, state: "closed", updated_at: iso(BASE + 120_000 + i * 1000),
  }));
  const fetchImpl = pageFetch(() => response(200, pageOne));
  const limited = await syncRepo({
    store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => BASE + 1e6,
  });
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(limited.scanned, 100);
  assert.equal(DEFAULT_MAX_PAGES, 10);

  store.db.prepare("UPDATE github_sync_cursors SET cursor_updated_at=? WHERE owner='acme'").run(BASE);
  const fetchImpl2 = pageFetch(() => response(200, pageOne));
  const explicit = await syncRepo({
    store, owner: "acme", repo: "site", token: "gho_t", fetchImpl: fetchImpl2, now: () => BASE + 1e6, maxPages: 2,
  });
  assert.equal(fetchImpl2.calls.length, 2);
  assert.equal(explicit.scanned, 200);
});

test("syncRepo backs off on 429/403 without advancing the cursor", async (t) => {
  const { store } = await makePluginStore(t);
  seedCursor(store, { cursor: 777, synced: 111 });
  const http = { status: 429, headers: { "retry-after": "5" } };
  const fetchImpl = pageFetch(() => response(http.status, { message: "slow down" }, http.headers));
  const at = BASE + 10_000;

  assertRateLimited(await syncRepo({ store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => at }), at, 777, 111);
  assertCursorBackoff(store, 777, at + 5000, "HTTP 429: slow down");
  // Inside the backoff window no request is made.
  const skipped = await syncRepo({ store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => at + 4000 });
  assert.equal(skipped.skipped, "backoff");
  assert.equal(fetchImpl.calls.length, 1);
  // Non-rate-limit 403 still backs off but reports forbidden.
  withEnv(t, {});
  resetCursor(store, 555, 222);
  Object.assign(http, { status: 403, headers: {} });
  const forbidden = await syncRepo({ store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => at });
  assert.equal(forbidden.skipped, "forbidden");
  assert.equal(forbidden.backoffUntil, at + 60_000);
  assert.equal(forbidden.cursorUpdatedAt, 555);

  // Rate-limited 403 is classified by rate-limit headers.
  resetCursor(store, 556, 223);
  http.headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(at / 1000) + 30) };
  const rate403 = await syncRepo({ store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => at });
  assert.equal(rate403.skipped, "rate_limited");
  assert.equal(rate403.backoffUntil, at + 31_000);
});

test("syncRepo retries once on 401 through refreshAuth", async (t) => {
  const { store } = await makePluginStore(t);
  const auths = [];
  const fetchImpl = pageFetch(({ opts }) => {
    auths.push(opts.headers.authorization);
    return auths.length === 1
      ? response(401, { message: "Bad credentials" })
      : response(200, []);
  });
  let refreshes = 0;
  const out = await syncRepo({
    store,
    owner: "acme",
    repo: "site",
    token: "gho_stale",
    fetchImpl,
    now: () => BASE,
    refreshAuth: async () => {
      refreshes++;
      return { connected: true, token: "gho_fresh" };
    },
  });
  assert.equal(refreshes, 1);
  assert.equal(auths.length, 2);
  assert.deepEqual(auths, ["Bearer gho_stale", "Bearer gho_fresh"]);
  assert.equal(out.skipped, null);
});

test("syncRepo reports disabled when refreshAuth cannot recover a 401", async (t) => {
  const { store } = await makePluginStore(t);
  const out = await syncRepo({
    store,
    owner: "acme",
    repo: "site",
    token: "gho_stale",
    fetchImpl: pageFetch(() => response(401, { message: "Bad credentials" })),
    now: () => BASE,
    refreshAuth: async () => ({
      connected: false,
      disabled: true,
      reason: "refresh_token_rejected",
    }),
  });
  assert.equal(out.skipped, "disabled");
  assert.equal(out.reason, "refresh_token_rejected");
  assert.equal(out.disabled, true);
});

test("syncRepo 401 invalidates the token, returns disabled and keeps cursor", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_t", accountLogin: "acme", keyInfo });
  seedCursor(store, { cursor: 999, synced: 333 });
  const fetchImpl = pageFetch(() => response(401, { message: "Bad credentials" }));
  const out = await syncRepo({
    store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => BASE,
  });
  assert.equal(out.disabled, true);
  assert.equal(out.skipped, "token_rejected");
  assert.equal(out.cursorUpdatedAt, 999);
  assert.equal(out.lastSyncedAt, 333);
  const cursor = store.db.prepare("SELECT * FROM github_sync_cursors WHERE owner='acme'").get();
  assert.equal(cursor.cursor_updated_at, 999);
  const state = evaluateCredentials({ store, env: process.env });
  assert.equal(state.disabled, true);
  assert.equal(state.reason, "token_rejected");
});

test("syncRepo reports HTTP failures, invalid payloads and preserves cursor", async (t) => {
  const { store } = await makePluginStore(t);
  seedCursor(store, { cursor: 444, synced: 111 });
  let reply = response(500, { message: "boom" });
  const fetchImpl = pageFetch(() => reply);
  const failed = await syncRepo({
    store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => BASE,
  });
  assert.equal(failed.skipped, "error");
  assert.equal(failed.reason, "http_error");
  assert.match(failed.error, /HTTP 500: boom/);
  assert.equal(failed.cursorUpdatedAt, 444);
  assert.equal(store.db.prepare("SELECT cursor_updated_at FROM github_sync_cursors WHERE owner='acme'").get().cursor_updated_at, 444);

  reply = response(200, { not: "an array" });
  const invalid = await syncRepo({
    store, owner: "acme", repo: "site", token: "gho_t", fetchImpl, now: () => BASE,
  });
  assert.equal(invalid.reason, "invalid_response");
  assert.equal(invalid.cursorUpdatedAt, 444);
  assert.equal(store.db.prepare("SELECT 1 FROM github_sync_cursors WHERE owner='acme'").get() !== undefined, true);
});
