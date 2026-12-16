// ensure-sidecar.test.js — SessionStart sidecar ensure: reuse, spawn, failures.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureSidecar } from "../../../../../../../plugins/adapters/claude/winch/lib/ensure-sidecar.js";

test("ensureSidecar returns resolved config without spawning when disabled or unconfigured", async () => {
  let spawned = 0;
  const spawnImpl = () => { spawned += 1; return { on() {}, unref() {} }; };
  const disabled = await ensureSidecar({
    env: { WINCH_DISPATCH_ENABLED: "0", WINCH_DISPATCH_URL: "http://d", WINCH_CLAUDE_STATE_DIR: "/tmp/s" },
    hostname: "host",
    spawnImpl,
  });
  assert.equal(disabled.sidecar, "disabled");
  assert.equal(disabled.consumerId, "claude:host");
  assert.equal(disabled.dispatchUrl, "http://d");
  assert.equal(disabled.started, false);
  assert.equal(spawned, 0);

  const missingBearer = await ensureSidecar({
    env: { WINCH_EXECUTOR_ID: "exec" },
    hostname: "host",
    spawnImpl,
  });
  assert.equal(missingBearer.sidecar, "not-configured");
  assert.equal(missingBearer.executorId, "exec");
  assert.equal(spawned, 0);

  const missingExecutor = await ensureSidecar({
    env: { WINCH_WEBHOOK_BEARER: "b" },
    hostname: "host",
    spawnImpl,
  });
  assert.equal(missingExecutor.sidecar, "not-configured");
  assert.equal(spawned, 0);
});

test("ensureSidecar reuses a live ready lock without spawning", async () => {
  let spawned = 0;
  const entry = {
    status: "ready",
    pid: 4242,
    port: 4123,
    url: "http://127.0.0.1:4123/wake",
    consumerId: "claude:host",
    executorId: "exec-live",
    dispatchUrl: "http://127.0.0.1:38293",
  };
  const result = await ensureSidecar({
    env: { WINCH_EXECUTOR_ID: "exec-new", WINCH_WEBHOOK_BEARER: "b", WINCH_CLAUDE_STATE_DIR: "/state" },
    hostname: "host",
    spawnImpl: () => { spawned += 1; },
    alive: () => true,
    commandOf: () => "node /x/sidecar.js",
    readLockImpl: () => entry,
  });
  assert.equal(spawned, 0);
  assert.equal(result.sidecar, "ready");
  assert.equal(result.alreadyRunning, true);
  assert.equal(result.started, false);
  assert.equal(result.port, 4123);
  assert.equal(result.url, "http://127.0.0.1:4123/wake");
  assert.equal(result.executorId, "exec-live");
});

test("ensureSidecar polls a starting live lock to ready", async () => {
  let clock = 0;
  const entries = [
    { status: "starting", pid: 99, consumerId: "claude:host" },
    { status: "starting", pid: 99, consumerId: "claude:host" },
    { status: "ready", pid: 99, port: 777, url: "http://127.0.0.1:777/wake", consumerId: "claude:host", executorId: "e" },
  ];
  let idx = 0;
  const result = await ensureSidecar({
    env: { WINCH_EXECUTOR_ID: "e", WINCH_WEBHOOK_BEARER: "b", WINCH_CLAUDE_STATE_DIR: "/state" },
    spawnImpl: () => { throw new Error("must not spawn"); },
    alive: () => true,
    commandOf: () => "node /x/sidecar.js",
    readLockImpl: () => entries[Math.min(idx++, entries.length - 1)],
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    timeoutMs: 1000,
    intervalMs: 100,
  });
  assert.equal(result.alreadyRunning, true);
  assert.equal(result.started, false);
  assert.equal(result.sidecar, "ready");
  assert.equal(result.port, 777);
});

test("ensureSidecar spawns a detached sidecar and waits for its ready lock", async () => {
  let clock = 0;
  let reads = 0;
  const spawned = [];
  const ready = {
    status: "ready",
    pid: 555,
    port: 9090,
    url: "http://127.0.0.1:9090/wake",
    consumerId: "claude:host",
    executorId: "exec-1",
  };
  const result = await ensureSidecar({
    env: {
      WINCH_EXECUTOR_ID: "exec-1",
      WINCH_WEBHOOK_BEARER: "bearer",
      WINCH_DISPATCH_TOKEN: "tok",
      WINCH_CLAUDE_STATE_DIR: "/state",
    },
    hostname: "host",
    spawnImpl: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      return { pid: 555, on() {}, unref() {} };
    },
    alive: () => true,
    commandOf: () => "node /x/sidecar.js",
    readLockImpl: () => {
      reads += 1;
      return reads >= 3 ? ready : null;
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    timeoutMs: 2000,
    intervalMs: 100,
  });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, process.execPath);
  assert.match(spawned[0].args[0], /lib\/sidecar\.js$/);
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[0].opts.stdio, "ignore");
  assert.equal(spawned[0].opts.env.WINCH_EXECUTOR_ID, "exec-1");
  assert.equal(spawned[0].opts.env.WINCH_WEBHOOK_BEARER, "bearer");
  assert.equal(spawned[0].opts.env.WINCH_DISPATCH_TOKEN, "tok");
  assert.equal(spawned[0].opts.env.WINCH_CLAUDE_STATE_DIR, "/state");
  assert.equal(spawned[0].opts.env.WINCH_CONSUMER_ID, "claude:host");
  assert.equal(result.started, true);
  assert.equal(result.alreadyRunning, false);
  assert.equal(result.sidecar, "ready");
  assert.equal(result.port, 9090);
});

test("ensureSidecar reports timeout and spawn failures without throwing", async () => {
  let clock = 0;
  const timedOut = await ensureSidecar({
    env: { WINCH_EXECUTOR_ID: "e", WINCH_WEBHOOK_BEARER: "b", WINCH_CLAUDE_STATE_DIR: "/state" },
    spawnImpl: () => ({ pid: 1, on() {}, unref() {} }),
    alive: () => true,
    commandOf: () => "node sidecar.js",
    readLockImpl: () => null,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    timeoutMs: 300,
    intervalMs: 100,
  });
  assert.equal(timedOut.started, true);
  assert.equal(timedOut.sidecar, "starting");
  assert.match(timedOut.error, /did not become ready/);

  const failed = await ensureSidecar({
    env: { WINCH_EXECUTOR_ID: "e", WINCH_WEBHOOK_BEARER: "b", WINCH_CLAUDE_STATE_DIR: "/state" },
    spawnImpl: () => { throw new Error("spawn ENOENT"); },
  });
  assert.equal(failed.started, false);
  assert.equal(failed.sidecar, "failed");
  assert.match(failed.error, /spawn ENOENT/);
  assert.match(failed.consumerId, /^claude:/);
});
