import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addOutcomes,
  backoffMsFromHeaders,
  emptyOutcomes,
  getCursor,
  maxPagesFrom,
  summary,
} from "../../../../../../plugins/server/github/winch/sync-pages.js";
import { HOST, parseTokenKey, writeTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import { TOKEN_KEY, makePluginStore, withEnv } from "./_helpers.js";

test("backoffMsFromHeaders honors retry-after seconds, dates and x-ratelimit-reset", () => {
  assert.equal(backoffMsFromHeaders(new Map([["retry-after", "2.5"]]), 0), 2500);
  assert.equal(
    backoffMsFromHeaders(new Map([["retry-after", "Wed, 21 Oct 2026 07:28:00 GMT"]]), Date.parse("2026-10-21T07:27:00Z")),
    60_000,
  );
  assert.equal(backoffMsFromHeaders(new Map([["x-ratelimit-reset", "3"]]), 1000), 3000);
  assert.equal(backoffMsFromHeaders(new Map([["retry-after", "later"]]), 0), null);
  assert.equal(backoffMsFromHeaders(null), null);
});

test("maxPagesFrom prefers the provided integer then env, else the default", () => {
  assert.equal(maxPagesFrom({}, 5), 5);
  assert.equal(maxPagesFrom({}, 0), 10);
  assert.equal(maxPagesFrom({ WINCH_GITHUB_SYNC_MAX_PAGES: "7" }, null), 7);
  assert.equal(maxPagesFrom({ WINCH_GITHUB_SYNC_MAX_PAGES: "x" }, null), 10);
  assert.equal(maxPagesFrom({}, null), 10);
});

test("outcomes accumulate field by field across deltas", () => {
  const target = emptyOutcomes();
  addOutcomes(target, {
    merged: 1, closed: 2, hitlClosed: 1, parentsClosed: 0,
    doneTasks: ["t1"], reopenedTasks: ["t2"], skipped: ["s1"],
  });
  addOutcomes(target, { merged: 1, closed: 0, hitlClosed: 0, parentsClosed: 2, doneTasks: [], reopenedTasks: [], skipped: [] });
  assert.deepEqual(target, {
    merged: 2, closed: 2, hitlClosed: 1, parentsClosed: 2,
    doneTasks: ["t1"], reopenedTasks: ["t2"], skipped: ["s1"],
  });
});

test("summary shapes the sync result and drops absent backoffUntil", () => {
  const base = summary({ owner: "acme", repo: "site", skipped: "backoff", backoffUntil: 42 });
  assert.equal(base.host, HOST);
  assert.equal(base.disabled, false);
  assert.equal(base.backoffUntil, 42);
  assert.equal("backoffUntil" in summary({ owner: "a", repo: "b" }), false);
});

test("getCursor reads the per-repo sync cursor row", async (t) => {
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const { store } = await makePluginStore(t);
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_c", keyInfo, at: 1 });
  assert.equal(getCursor(store, { host: HOST, owner: "acme", repo: "site" }), null);
  store.db.prepare(`
    INSERT INTO github_sync_cursors(host, owner, repo, cursor_updated_at)
    VALUES (?, ?, ?, ?)
  `).run(HOST, "acme", "site", 99);
  const cur = getCursor(store, { host: HOST, owner: "acme", repo: "site" });
  assert.equal(cur.cursor_updated_at, 99);
});
