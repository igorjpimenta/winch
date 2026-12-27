import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertOpenPrTarget,
  assertRemoteBranch,
  createPullRequest,
  fetchOpenPrs,
  makeAuthRequest,
  openPrResult,
} from "../../../../../../plugins/server/github/winch/pr-open.js";
import { HOST, parseTokenKey, writeTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import { TOKEN_KEY, bindGithubTask, fakeFetch, makePluginStore, response, seedTask, withEnv } from "./_helpers.js";

const KEY_INFO = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });

async function seededStore(t) {
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const { store } = await makePluginStore(t);
  writeTokenRow(store, { token: "gho_t", keyInfo: KEY_INFO, at: 1 });
  const { task } = seedTask(store);
  const row = bindGithubTask(store, task, { branch: "winch/TASK-1" });
  return { store, task, row };
}

test("assertOpenPrTarget validates item, binding, host, worktree and branch", async (t) => {
  const { store, task, row } = await seededStore(t);
  assert.throws(() => assertOpenPrTarget(store, "", {}), /itemId/);
  assert.throws(() => assertOpenPrTarget(store, "missing", {}), /not found/);
  const out = assertOpenPrTarget(store, task.id, { title: "x" });
  assert.equal(out.owner, "acme");
  assert.equal(out.repo, "site");
  assert.equal(out.branch, "winch/TASK-1");
  assert.equal(out.epicId, task.epic_id);
  store.db.prepare("UPDATE repo_checkouts SET state='bound' WHERE id=?").run(row.id);
  assert.throws(() => assertOpenPrTarget(store, task.id, {}), /no ready worktree/);
});

test("makeAuthRequest retries once with the refreshed token on 401", async () => {
  const fetchImpl = fakeFetch(({ call }) => response(call === 1 ? 401 : 200, { ok: 1 }));
  const authRequest = makeAuthRequest({
    state: { token: "t1" },
    fetchImpl,
    version: "test",
    refreshAuth: async () => ({ token: "t2", connected: true, disabled: false }),
  });
  const first = await authRequest({ url: "https://api.github.com/x" });
  assert.equal(first.status, 200);
  assert.equal(fetchImpl.calls[0].opts.headers.authorization, "Bearer t1");
  assert.equal(fetchImpl.calls[1].opts.headers.authorization, "Bearer t2");
  await assert.rejects(
    () => makeAuthRequest({
      state: { token: "t1" },
      fetchImpl: fakeFetch(() => response(401, {})),
      version: "test",
      refreshAuth: async () => ({ token: "t2", connected: false, disabled: true, reason: "token_rejected" }),
    })({ url: "https://api.github.com/x" }),
    /plugin disabled/,
  );
});

test("fetchOpenPrs filters by head ref and falls back to the first open PR", async (t) => {
  const { store } = await seededStore(t);
  const rows = [{ head: { ref: "other" }, number: 7 }, { head: { ref: "winch/TASK-1" }, number: 9 }];
  const fetchImpl = fakeFetch(({ url }) => {
    assert.match(String(url), /\/pulls\?state=open&head=acme%3Awinch%2FTASK-1$/);
    return response(200, rows);
  });
  const authRequest = makeAuthRequest({ state: { token: "gho_t" }, fetchImpl, version: "test" });
  const found = await fetchOpenPrs({ authRequest, owner: "acme", repo: "site", branch: "winch/TASK-1", store, now: () => 1 });
  assert.equal(found.number, 9);
  const fallback = await fetchOpenPrs({
    authRequest: makeAuthRequest({
      state: { token: "gho_t" },
      fetchImpl: fakeFetch(() => response(200, rows.filter((r) => r.number === 7))),
      version: "test",
    }),
    owner: "acme", repo: "site", branch: "winch/TASK-1", store, now: () => 1,
  });
  assert.equal(fallback.number, 7);
  await assert.rejects(
    () => fetchOpenPrs({
      authRequest: makeAuthRequest({ state: { token: "gho_t" }, fetchImpl: fakeFetch(() => response(401, {})), version: "test" }),
      owner: "acme", repo: "site", branch: "winch/TASK-1", store, now: () => 1,
    }),
    /plugin disabled: token_rejected/,
  );
});

test("createPullRequest requires a body and surfaces GitHub failures", async (t) => {
  const { store, task } = await seededStore(t);
  const base = { store, task, owner: "acme", repo: "site", branch: "winch/TASK-1", desiredBase: "main" };
  const ok200 = (data) => Promise.resolve({ ok: true, status: 200, data, error: null });
  await assert.rejects(
    () => createPullRequest({ ...base, args: {}, authRequest: ok200, now: () => 1, fetchOpen: () => null }),
    /body is required/,
  );
  await assert.rejects(
    () => assertRemoteBranch({
      authRequest: () => Promise.resolve(response(404, {})),
      owner: "acme", repo: "site", branch: "nope", store, now: () => 1,
    }),
    /does not exist on github.com\/acme\/site/,
  );
  const created = await createPullRequest({
    ...base, args: { body: "changes", title: "Task" },
    authRequest: ({ body }) => ok200({ number: 5, head: { ref: body.head } }),
    now: () => 1, fetchOpen: () => null,
  });
  assert.equal(created.created, true);
  assert.equal(created.pr.number, 5);
});

test("openPrResult shapes the command output from the persisted record", () => {
  const task = { id: "t1" };
  const record = {
    number: 9, url: "https://github.com/acme/site/pull/9", state: "OPEN",
    title: "Task", head: "winch/TASK-1", base: "main", updated_at: 55,
  };
  const out = openPrResult({ task, owner: "acme", repo: "site", record, created: true, updated: false });
  assert.deepEqual(out, {
    itemId: "t1", host: HOST, owner: "acme", repo: "site", number: 9,
    url: "https://github.com/acme/site/pull/9", state: "OPEN", title: "Task",
    head: "winch/TASK-1", base: "main", updatedAt: 55, created: true, updated: false,
  });
});
