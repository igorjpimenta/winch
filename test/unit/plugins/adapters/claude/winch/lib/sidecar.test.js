// sidecar.test.js — the lockfile-guarded Claude sidecar: ready lock, dispatch
// register/recover, wake receiver auth/ping/standby/duplicate, headless wake
// child usage + settle, duplicate lock refusal and clean close.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { startSidecar } from "../../../../../../../plugins/adapters/claude/winch/lib/sidecar.js";
import { lockPathFor } from "../../../../../../../plugins/adapters/claude/winch/lib/lock.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeClaude(dir) {
  const file = path.join(dir, "fake-claude.mjs");
  writeFileSync(file, [
    `#!${process.execPath}`,
    'import { appendFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    "appendFileSync(process.env.WAKE_TRACE, JSON.stringify({ pid: process.pid, cwd: process.cwd(), args, env: {",
    "  WINCH_HARNESS: process.env.WINCH_HARNESS,",
    "  WINCH_AGENT: process.env.WINCH_AGENT,",
    "  WINCH_CONSUMER_ID: process.env.WINCH_CONSUMER_ID,",
    "  WINCH_EXECUTOR_ID: process.env.WINCH_EXECUTOR_ID,",
    "  WINCH_CLAUDE_WAKE_SESSION_ID: process.env.WINCH_CLAUDE_WAKE_SESSION_ID,",
    "  WINCH_CLAUDE_WAKE_OLD_EXTERNAL_ID: process.env.WINCH_CLAUDE_WAKE_OLD_EXTERNAL_ID,",
    "  WINCH_CLAUDE_WAKE_ITEM_ID: process.env.WINCH_CLAUDE_WAKE_ITEM_ID,",
    "  WINCH_CLAUDE_WAKE_ADMISSION_ID: process.env.WINCH_CLAUDE_WAKE_ADMISSION_ID,",
    "  WINCH_CLAUDE_WAKE_ATTEMPT_NO: process.env.WINCH_CLAUDE_WAKE_ATTEMPT_NO,",
    "  WINCH_SESSION: process.env.WINCH_SESSION,",
    "} }) + \"\\n\");",
    "const delay = Number(process.env.WAKE_DELAY_MS ?? 10);",
    "setTimeout(() => {",
    '  console.log(JSON.stringify({',
    '    type: "result", subtype: "success", uuid: "u-" + process.pid,',
    '    session_id: args.includes("--resume") ? (process.env.WINCH_CLAUDE_WAKE_OLD_EXTERNAL_ID ?? "sess-old") : "sess-wake",',
    "    total_cost_usd: 0.3, usage: { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 2 },",
    '    modelUsage: { "claude-sonnet": {} },',
    "  }));",
    "  process.exit(0);",
    "}, delay);",
  ].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

function dispatchFetch(state) {
  const calls = { register: [], recover: [], notify: [], usage: [] };
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url.endsWith("/dispatch/register")) {
      calls.register.push({ body, auth: init.headers?.authorization });
      return { ok: true, status: 201, json: async () => ({ ok: true }) };
    }
    if (url.endsWith("/dispatch/recover")) {
      calls.recover.push({ body, auth: init.headers?.authorization });
      return { ok: true, status: 200, json: async () => state.recoverBody ?? {} };
    }
    if (url.endsWith("/dispatch/notify")) {
      calls.notify.push({ body, auth: init.headers?.authorization });
      return { ok: true, status: 202, json: async () => ({ ok: true }) };
    }
    if (url.endsWith("/usage")) {
      calls.usage.push({ body, auth: init.headers?.authorization });
      return { ok: true, status: 201, json: async () => ({ ok: true }) };
    }
    if (url.includes("/capabilities/workspace")) {
      calls.capabilities = calls.capabilities ?? [];
      calls.capabilities.push({ url, auth: init.headers?.authorization });
      return { ok: true, status: 200, json: async () => ({ data: { path: state.capabilityPath ?? "/tmp", exists: true } }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { calls, fetchImpl };
}

async function waitFor(predicate, message = "condition", timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${message}`);
    await sleep(20);
  }
}

function baseConfig() {
  return {
    harness: "claude",
    consumerId: "claude:host",
    executorId: "exec-1",
    dispatchUrl: "http://dispatch.test",
    sidecarPort: 0,
    dispatchEnabled: true,
  };
}

function baseEnv(dir, trace) {
  return {
    ...process.env,
    WINCH_EXECUTOR_ID: "exec-1",
    WINCH_WEBHOOK_BEARER: "bearer-1",
    WINCH_DISPATCH_TOKEN: "mgmt-1",
    WINCH_CLAUDE_STATE_DIR: dir,
    WAKE_TRACE: trace,
    WAKE_DELAY_MS: "10",
  };
}

test("sidecar locks ready, registers fresh once, recovers resume/start and closes", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-sidecar-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.jsonl");
  const bin = fakeClaude(dir);
  const fetchState = {};
  const { calls, fetchImpl } = dispatchFetch(fetchState);
  const env = baseEnv(stateDir, trace, dir);
  let sidecar = null;
  try {
    sidecar = await startSidecar({
      stateDir,
      config: baseConfig(),
      env,
      hostname: "host",
      claudeBin: bin,
      winchBin: "/bin/winch",
      fetchImpl,
      logger: null,
      commandOf: () => "node sidecar.js",
      alive: () => true,
      reconcileMs: 0,
      sweepIntervalMs: 0,
      runSweep: async () => true,
    });
    assert.equal(sidecar.acquired, true);
    assert.match(sidecar.url, /^http:\/\/127\.0\.0\.1:\d+\/wake$/);
    const lock = JSON.parse(readFileSync(lockPathFor(stateDir), "utf8"));
    assert.equal(lock.status, "ready");
    assert.equal(lock.port, sidecar.port);
    assert.equal(lock.url, sidecar.url);
    assert.equal(lock.executorId, "exec-1");
    assert.equal(lock.consumerId, "claude:host");
    await sidecar.registered;
    assert.equal(calls.register.length, 1);
    assert.equal(calls.register[0].body.fresh, true);
    assert.equal(calls.register[0].auth, "Bearer mgmt-1");
    assert.equal(calls.register[0].body.url, sidecar.url);
    assert.equal(calls.register[0].body.bearer, "bearer-1");

    fetchState.recoverBody = {
      resume: [{
        task: { id: "TASK-R", assignee_agent: "atlas" },
        attemptId: "att-r",
        attemptNo: 1,
        sessionId: "WS-R",
        externalSessionId: "sess-old",
        sessionKey: "claude:atlas:sess-old",
        leaseEpoch: 2,
      }],
      start: [{
        admissionId: "ADM-S",
        itemId: "TASK-S",
        agent: "atlas",
        kind: "task",
        attemptNo: 1,
        leaseEpoch: 0,
        eventId: "ev-1",
      }],
    };
    await sidecar.runOnce();
    assert.equal(calls.register.length, 2);
    assert.equal(calls.register[1].body.fresh, false, "subsequent registrations are not fresh");
    assert.equal(calls.recover.length, 2);

    await waitFor(() => calls.notify.length === 2, "two wakes to settle");
    await waitFor(() => calls.usage.length === 2, "two wakes to report usage");
    const traced = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(traced.length, 2);
    const resume = traced.find((t) => t.args.includes("--resume"));
    const start = traced.find((t) => !t.args.includes("--resume"));
    assert.ok(resume, "resume child spawned");
    assert.ok(start, "start child spawned");
    assert.equal(resume.args[resume.args.indexOf("--resume") + 1], "sess-old");
    assert.equal(resume.env.WINCH_CLAUDE_WAKE_SESSION_ID, "WS-R");
    assert.equal(resume.env.WINCH_CLAUDE_WAKE_OLD_EXTERNAL_ID, "sess-old");
    assert.equal(resume.env.WINCH_CLAUDE_WAKE_ITEM_ID, "TASK-R");
    assert.equal(resume.env.WINCH_CONSUMER_ID, "claude:host");
    assert.equal(resume.env.WINCH_SESSION, undefined);
    assert.equal(start.env.WINCH_CLAUDE_WAKE_ITEM_ID, "TASK-S");
    assert.equal(start.env.WINCH_CLAUDE_WAKE_ADMISSION_ID, "ADM-S");
    assert.equal(start.env.WINCH_CLAUDE_WAKE_ATTEMPT_NO, "1");
    assert.match(start.args.at(-1), /Claim task TASK-S/);
    assert.match(resume.args.at(-1), /Resume TASK-R/);

    const resumeUsage = calls.usage.find((u) => u.body.sessionKey === "claude:atlas:sess-old");
    assert.ok(resumeUsage, "resume usage uses the recovered session key");
    assert.equal(resumeUsage.auth, "Bearer mgmt-1");
    assert.equal(resumeUsage.body.usage.model, "claude-sonnet");
    assert.equal(resumeUsage.body.usage.tokensIn, 12);
    assert.equal(resumeUsage.body.usage.tokensOut, 7);
    assert.equal(resumeUsage.body.usage.cacheRead, 2);
    assert.equal(resumeUsage.body.usage.costUsd, 0.3);
    assert.match(resumeUsage.body.turnRef, /^u-\d+$/);
    const startUsage = calls.usage.find((u) => u.body.sessionKey === "claude:atlas:sess-wake");
    assert.ok(startUsage, "start usage uses the minted Claude session id");

    const resumeSettle = calls.notify.find((n) => n.body.itemId === "TASK-R");
    assert.ok(resumeSettle);
    assert.equal(resumeSettle.body.attemptId, "att-r");
    assert.equal(resumeSettle.body.attemptNo, 1);
    assert.equal(resumeSettle.body.consumerId, "claude:host");
    const startSettle = calls.notify.find((n) => n.body.admissionId === "ADM-S");
    assert.ok(startSettle);
    assert.equal(startSettle.body.attemptNo, 1);
    assert.equal(startSettle.auth, "Bearer mgmt-1");

    await sidecar.close();
    assert.equal(sidecar.closed, true);
    assert.equal(existsSync(lockPathFor(stateDir)), false, "lock released on close");
    assert.equal(await sidecar.runOnce(), null);
    sidecar = null;
  } finally {
    if (sidecar) await sidecar.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("receiver enforces bearer, ping, standby and duplicate admission dedupe", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-sidecar-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.jsonl");
  const bin = fakeClaude(dir);
  const fetchState = { capabilityPath: dir };
  const { calls, fetchImpl } = dispatchFetch(fetchState);
  const env = { ...baseEnv(stateDir, trace, dir), WAKE_DELAY_MS: "250" };
  let sidecar = null;
  try {
    sidecar = await startSidecar({
      stateDir,
      config: baseConfig(),
      env,
      hostname: "host",
      claudeBin: bin,
      winchBin: "/bin/winch",
      fetchImpl,
      logger: null,
      commandOf: () => "node sidecar.js",
      alive: () => true,
      reconcileMs: 0,
      sweepIntervalMs: 0,
      runSweep: async () => true,
    });
    await sidecar.registered;
    const post = (body, bearer = "bearer-1") => fetch(sidecar.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
    const bad = await post({ type: "ping" }, "wrong");
    assert.equal(bad.status, 401);
    const ping = await post({ type: "ping" });
    assert.equal(ping.status, 200);
    assert.deepEqual(await ping.json(), { ok: true, test: true });
    const invalid = await post({ type: "wake", itemId: "TASK-X" });
    assert.equal(invalid.status, 400);
    const standby = await post({ type: "wake", admissionId: "ADM-ST", itemId: "TASK-ST", agent: "atlas", kind: "task", execution: "standby" });
    assert.equal(standby.status, 202);
    assert.equal((await standby.json()).standby, true);

    const wake = { type: "wake", admissionId: "ADM-D", itemId: "TASK-D", agent: "atlas", kind: "task", attemptNo: 1, leaseEpoch: 0, capabilities: ["workspace"] };
    const [first, second] = await Promise.all([post(wake), post(wake)]);
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    const bodies = [await first.json(), await second.json()];
    assert.equal(bodies.filter((b) => b.duplicate === true).length, 1, "second delivery is deduped");
    await waitFor(() => calls.notify.length === 1, "single settled wake");
    const traced = readFileSync(trace, "utf8").trim().split("\n");
    assert.equal(traced.length, 1, "one child per admission/attempt");
    const entry = JSON.parse(traced[0]);
    assert.match(entry.args.at(-1), /Claim task TASK-D/);
    assert.equal(entry.cwd, realpathSync(dir), "the receiver resolves the workspace and token");
    assert.equal(calls.capabilities[0].auth, "Bearer mgmt-1");
    await sidecar.close();
    sidecar = null;
  } finally {
    if (sidecar) await sidecar.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a second sidecar on the same store reuses the live lock without listening", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-sidecar-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.jsonl");
  const bin = fakeClaude(dir);
  const { fetchImpl } = dispatchFetch({});
  const env = baseEnv(stateDir, trace, dir);
  const common = {
    stateDir,
    config: baseConfig(),
    env,
    hostname: "host",
    claudeBin: bin,
    winchBin: "/bin/winch",
    fetchImpl,
    logger: null,
    commandOf: () => "node sidecar.js",
    alive: () => true,
    reconcileMs: 0,
    sweepIntervalMs: 0,
    runSweep: async () => true,
  };
  const first = await startSidecar(common);
  try {
    const second = await startSidecar(common);
    assert.equal(second.acquired, false);
    assert.equal(second.existing.status, "ready");
    assert.equal(second.existing.port, first.port);
  } finally {
    await first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("the sidecar periodically reaps orphaned claude wake records", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-sidecar-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.jsonl");
  const bin = fakeClaude(dir);
  const { fetchImpl } = dispatchFetch({});
  const env = baseEnv(stateDir, trace, dir);
  let sidecar = null;
  const dead = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  const deadPid = dead.pid;
  await once(dead, "exit");
  try {
    sidecar = await startSidecar({
      stateDir,
      config: baseConfig(),
      env,
      hostname: "host",
      claudeBin: bin,
      winchBin: "/bin/winch",
      fetchImpl,
      logger: null,
      commandOf: () => "node sidecar.js",
      alive: () => false,
      reconcileMs: 0,
      sweepIntervalMs: 0,
      wakeSweepIntervalMs: 20,
      runSweep: async () => true,
    });
    await sidecar.registered;
    const wakeDir = path.join(stateDir, "claude-wakes");
    const record = path.join(wakeDir, `wake-${deadPid}-${deadPid}.json`);
    await import("node:fs").then((fs) => {
      fs.mkdirSync(wakeDir, { recursive: true });
      fs.writeFileSync(record, JSON.stringify({ pid: deadPid, ownerPid: deadPid, agent: "atlas", itemId: "TASK-STALE" }));
    });
    await waitFor(() => !existsSync(record), "periodic orphan sweep", 3000);
    await sidecar.close();
    sidecar = null;
  } finally {
    if (sidecar) await sidecar.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
