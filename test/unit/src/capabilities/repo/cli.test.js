import { test } from "node:test";
import assert from "node:assert/strict";
import { runRepo } from "../../../../../src/capabilities/repo/cli.js";

function capture(t) {
  const originalLog = console.log;
  const originalError = console.error;
  const originalExit = process.exit;
  const originalExitCode = process.exitCode;
  const logs = [];
  const errors = [];
  const exits = [];
  console.log = (...args) => logs.push(args.join(" "));
  console.error = (...args) => errors.push(args.join(" "));
  process.exit = (code) => {
    exits.push(code);
    throw new Error(`exit:${code}`);
  };
  t.after(() => {
    console.log = originalLog;
    console.error = originalError;
    process.exit = originalExit;
    process.exitCode = originalExitCode;
  });
  return { logs, errors, exits };
}

function makeRepoActions(calls, { check = null, checkout = null }) {
  return {
    remote_add({ args }) {
      calls.push({ remoteAdd: args });
      return { key: "github.com/acme/site", url: args.remote };
    },
    prune({ args }) {
      calls.push({ prune: args });
      return { pruned: [], kept: [], dryRun: args.dryRun };
    },
    list({ args }) {
      calls.push({ list: args });
      return [{ item_id: "TASK-1" }];
    },
    check({ itemId, args }) {
      calls.push({ check: { itemId, args } });
      return check ?? { ok: true, branch: "main" };
    },
    async checkout({ itemId, args }) {
      calls.push({ checkout: { itemId, args } });
      if (checkout) return checkout(itemId, args);
      return { state: "ready", path: `/ws/${itemId}`, error: null };
    },
    bind({ itemId, args, cli }) {
      calls.push({ bind: { itemId, args, cli } });
      return { item_id: itemId, remote: args.remote, base: args.base ?? "main", branch: args.branch ?? `winch/${itemId}` };
    },
  };
}

function fakeStore({ taskIds = ["TASK-1"], check = null, checkout = null } = {}) {
  const calls = [];
  const store = {
    calls,
    closed: false,
    capability: {
      read(name, itemId) {
        calls.push({ read: [name, itemId] });
        return { name, itemId, data: { state: "ready", exists: true } };
      },
    },
    repo: {
      taskIds(scope) {
        calls.push({ taskIds: scope });
        return taskIds;
      },
      get(itemId) {
        return { path: `/ws/${itemId}` };
      },
      remoteList() {
        calls.push({ remoteList: true });
        return [{ key: "github.com/acme/site", exists: true }];
      },
      actions: makeRepoActions(calls, { check, checkout }),
    },
    close() { store.closed = true; },
  };
  return store;
}

function makeCheckStore() {
  const checkStore = fakeStore();
  checkStore.repo.actions.check = ({ itemId, args }) => {
    checkStore.calls.push({ check: { itemId, args } });
    return itemId === "TASK-2" ? { ok: false, error: "no base" } : { ok: true };
  };
  checkStore.repo.taskIds = (scope) => { checkStore.calls.push({ taskIds: scope }); return ["TASK-1", "TASK-2"]; };
  return checkStore;
}

test("remote add and list route through the repo layer and print JSON", async (t) => {
  const { logs } = capture(t);
  const store = fakeStore();
  await runRepo({ rest: ["remote", "add", "--remote", "https://example.test/acme/site.git"], openStore: () => store });
  assert.deepEqual(store.calls[0].remoteAdd, { remote: "https://example.test/acme/site.git" });
  assert.equal(JSON.parse(logs[0]).key, "github.com/acme/site");
  assert.equal(store.closed, true);

  const store2 = fakeStore();
  await runRepo({ rest: ["remote", "list"], openStore: () => store2 });
  assert.equal(JSON.parse(logs[1])[0].exists, true);
  assert.equal(store2.closed, true);
});

test("prune parses idle/force/dry-run flags and forwards them", async (t) => {
  const { logs } = capture(t);
  const store = fakeStore();
  await runRepo({
    rest: ["prune", "--older-than-ms", "500", "--dry-run", "--force"],
    openStore: () => store,
  });
  assert.deepEqual(store.calls[0].prune, { olderThanMs: 500, dryRun: true, force: true });
  assert.deepEqual(JSON.parse(logs[0]), { pruned: [], kept: [], dryRun: true });
  assert.equal(store.closed, true);
});

test("show reads the capability block and list forwards filters", async (t) => {
  const { logs } = capture(t);
  const store = fakeStore();
  await runRepo({ rest: ["show", "--item", "TASK-1"], openStore: () => store });
  assert.deepEqual(store.calls[0].read, ["repo", "TASK-1"]);
  assert.equal(JSON.parse(logs[0]).data.state, "ready");
  assert.equal(store.closed, true);

  const store2 = fakeStore();
  await runRepo({
    rest: ["list", "--story", "STORY-1", "--remote", "github.com/acme/site"],
    openStore: () => store2,
  });
  assert.deepEqual(store2.calls.find((c) => c.list).list, {
    itemId: undefined,
    storyId: "STORY-1",
    epicId: undefined,
    remote: "github.com/acme/site",
  });
  assert.deepEqual(JSON.parse(logs[1]), [{ item_id: "TASK-1" }]);
  assert.equal(store2.closed, true);
});

test("bind maps scoped task ids to action calls and shapes single/bulk output", async (t) => {
  const { logs, errors } = capture(t);
  const store = fakeStore({ taskIds: ["TASK-1", "TASK-2"] });
  await runRepo({
    rest: ["bind", "--item", "TASK-1", "--remote", "github.com/acme/site", "--branch", "feature"],
    openStore: () => store,
  });
  assert.equal(store.calls.filter((c) => c.bind).length, 2);
  assert.deepEqual(store.calls.find((c) => c.bind).bind.args, {
    remote: "github.com/acme/site",
    base: undefined,
    branch: "feature",
    force: false,
  });
  assert.equal(store.calls.find((c) => c.bind).bind.cli, true);
  assert.match(errors[0], /--branch overrides winch\/<item-id>/);
  assert.equal(JSON.parse(logs[0]).item_id, "TASK-1");
  assert.equal(store.closed, true);

  const store2 = fakeStore({ taskIds: ["TASK-1", "TASK-2"] });
  await runRepo({ rest: ["bind", "--story", "STORY-1", "--remote", "github.com/acme/site"], openStore: () => store2 });
  const bulk = JSON.parse(logs[1]);
  assert.equal(bulk.count, 2);
  assert.deepEqual(bulk.bound.map((r) => r.item_id), ["TASK-1", "TASK-2"]);
  assert.equal(store2.closed, true);
});

test("check and checkout report per-item failures and set exit code 1", async (t) => {
  const { logs } = capture(t);
  const checkStore = makeCheckStore();
  await runRepo({ rest: ["check", "--story", "STORY-1"], openStore: () => checkStore });
  const checked = JSON.parse(logs[0]);
  assert.equal(checked.count, 2);
  assert.equal(checked.failed, 1);
  assert.equal(process.exitCode, 1);
  assert.equal(checkStore.closed, true);

  process.exitCode = 0;
  const checkoutStore = fakeStore({
    checkout: async (itemId) => {
      if (itemId === "TASK-2") throw new Error("lock busy");
      return { state: "ready", path: `/ws/${itemId}`, error: null };
    },
  });
  checkoutStore.repo.taskIds = (scope) => { checkoutStore.calls.push({ taskIds: scope }); return ["TASK-1", "TASK-2"]; };
  await runRepo({ rest: ["checkout", "--epic", "EPIC-1", "--force"], openStore: () => checkoutStore });
  const checkedOut = JSON.parse(logs[1]);
  assert.equal(checkedOut.count, 2);
  assert.equal(checkedOut.failed, 1);
  assert.equal(checkedOut.results[0].ok, true);
  assert.equal(checkedOut.results[1].ok, false);
  assert.equal(checkedOut.results[1].error, "lock busy");
  assert.equal(checkedOut.results[1].path, "/ws/TASK-2");
  assert.equal(process.exitCode, 1);
  assert.equal(checkoutStore.closed, true);
});

test("invalid verbs and arguments fail before opening the store", async (t) => {
  const { errors, exits } = capture(t);
  const openStore = () => { throw new Error("should not open"); };
  const cases = [
    ["bogus"],
    ["remote"],
    ["remote", "add"],
    ["show"],
    ["bind", "--item", "TASK-1"],
    ["check", "--item", "TASK-1", "--timeout-ms", "zero"],
    ["prune", "--older-than-ms=-1"],
  ];
  for (const rest of cases) {
    await assert.rejects(() => runRepo({ rest, openStore }), /exit:2/);
  }
  assert.deepEqual(exits, Array(cases.length).fill(2));
  assert.match(errors[0], /usage: winch capability repo/);
  assert.match(errors.at(-1), /--older-than-ms must be a non-negative integer/);
});
