import { test } from "node:test";
import assert from "node:assert/strict";
import { runCapability } from "../../../../src/cli/capability.js";

function capture(t) {
  const originalLog = console.log;
  const originalError = console.error;
  const originalExit = process.exit;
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
  });
  return { logs, errors, exits };
}

function fakeStore(calls = []) {
  const store = {
    closed: false,
    capability: {
      list() {
        return [
          { name: "workspace", enabled: false, known: true, config: { root: "/srv/ws" }, updated_at: 10, host: [] },
          {
            name: "repo", enabled: true, known: true, config: {}, updated_at: 15,
            engines: [{ bin: "git", since: ">=2.20.0", ok: false, reason: "missing", have: null }],
          },
          { name: "ghost", enabled: false, known: false, config: {}, updated_at: 20 },
        ];
      },
      set(name, patch) {
        calls.push({ set: name, patch });
        return { name, enabled: patch.enabled ?? true, known: true, config: patch.config ?? { root: "/srv/ws" }, updated_at: 30 };
      },
      provision(name, itemId) {
        calls.push({ provision: name, itemId });
        return { id: "ws-1", item_id: itemId, state: "active" };
      },
    },
    close() { store.closed = true; },
  };
  return store;
}

test("list maps capability rows with metadata and redacts nothing", async (t) => {
  const { logs } = capture(t);
  const store = fakeStore();
  await runCapability({ rest: ["list"], openStore: () => store });
  const [workspace, repo, ghost] = JSON.parse(logs[0]);
  assert.equal(workspace.name, "workspace");
  assert.equal(workspace.appliesTo[0], "task");
  assert.equal(workspace.summary, "a directory of its own, created with the task and kept until it closes");
  assert.deepEqual(workspace.config, { root: "/srv/ws" });
  assert.deepEqual(repo.engines, [{ bin: "git", since: ">=2.20.0", ok: false, reason: "missing", have: null }],
    "the operator can see a missing binary without running the verb that would fail");
  assert.equal(ghost.known, false);
  assert.deepEqual(ghost.appliesTo, []);
  assert.equal(store.closed, true);
});

test("set parses config JSON and passes the toggle to the store", async (t) => {
  const { logs } = capture(t);
  const calls = [];
  const store = fakeStore(calls);
  await runCapability({
    rest: ["set", "workspace", "--disabled", "--config", "{\"root\":\"/tmp/ws\"}"],
    openStore: () => store,
  });
  assert.deepEqual(calls[0], { set: "workspace", patch: { enabled: false, config: { root: "/tmp/ws" } } });
  const out = JSON.parse(logs[0]);
  assert.equal(out.name, "workspace");
  assert.equal(out.enabled, false);
  assert.deepEqual(out.config, { root: "/tmp/ws" });
  assert.equal(store.closed, true);
});

test("provision creates the missing layer and prints it", async (t) => {
  const { logs } = capture(t);
  const calls = [];
  const store = fakeStore(calls);
  await runCapability({ rest: ["provision", "workspace", "--item", "TASK-1"], openStore: () => store });
  assert.deepEqual(calls[0], { provision: "workspace", itemId: "TASK-1" });
  assert.deepEqual(JSON.parse(logs[0]), { id: "ws-1", item_id: "TASK-1", state: "active" });
  assert.equal(store.closed, true);
});

test("capability-owned commands delegate under the capability name", async (t) => {
  const { errors, exits } = capture(t);
  await assert.rejects(
    () => runCapability({ rest: ["repo", "bogus"], openStore: () => { throw new Error("should not open"); } }),
    /exit:2/,
  );
  assert.deepEqual(exits, [2]);
  assert.match(errors[0], /usage: winch capability repo/);
});

test("capability argument validation refuses bad names and options", async (t) => {
  const { errors, exits } = capture(t);
  const openStore = () => { throw new Error("should not open"); };
  for (const rest of [
    ["bogus"],
    ["set"],
    ["set", "nope", "--enabled"],
    ["set", "workspace"],
    ["set", "workspace", "--enabled", "--disabled"],
    ["set", "workspace", "--config", "[1]"],
    ["provision", "workspace"],
  ]) {
    await assert.rejects(() => runCapability({ rest, openStore }), /exit:2/);
  }
  assert.equal(exits.length, 7);
  assert.match(errors[0], /usage: winch capability/);
  assert.match(errors[1], /usage: winch capability set/);
  assert.match(errors[2], /unknown capability: nope \(known: workspace, repo\)/);
  assert.match(errors[3], /needs --enabled, --disabled or --config/);
  assert.match(errors[4], /choose one of --enabled or --disabled/);
  assert.match(errors[5], /--config must be a JSON object/);
  assert.match(errors[6], /usage: winch capability provision/);
});
