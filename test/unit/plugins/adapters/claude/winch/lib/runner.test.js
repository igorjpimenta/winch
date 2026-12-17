// runner.test.js — headless Claude wake children: args/env, original-transcript
// resume, explicit-signal fresh fallback, usage/cost delta, settle on exit and
// orphan reaping.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildHeadlessArgs, buildWakeEnv, createWakeRunner } from "../../../../../../../plugins/adapters/claude/winch/lib/runner.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeBin(dir, body, name = "fake-claude.mjs") {
  const file = path.join(dir, name);
  writeFileSync(file, `#!${process.execPath}\n${body}`);
  chmodSync(file, 0o755);
  return file;
}

async function deadPid() {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  const pid = child.pid;
  await once(child, "exit");
  return pid;
}

function recorder() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 201, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

async function withHold(fn) {
  const hold = setInterval(() => {}, 25);
  try { return await fn(); } finally { clearInterval(hold); }
}

test("buildHeadlessArgs carries host permissions, winch MCP config and resume id", () => {
  const args = buildHeadlessArgs({
    frame: { agent: "atlas", message: "Claim task TASK-1" },
    harness: "claude",
    consumerId: "claude:host",
    executorId: "exec-1",
    winchBin: "/bin/winch",
    resumeId: "sess-old",
  });
  assert.equal(args[0], "-p");
  assert.equal(args[args.indexOf("--output-format") + 1], "json");
  assert.equal(args[args.indexOf("--permission-mode") + 1], "auto");
  assert.equal(args[args.indexOf("--permission-prompts") + 1], "host");
  assert.equal(args[args.indexOf("--permission-prompt-tool") + 1], "mcp__winch__permission_prompt");
  assert.equal(args[args.indexOf("--resume") + 1], "sess-old");
  assert.equal(args.at(-1), "Claim task TASK-1");
  const mcp = JSON.parse(args[args.indexOf("--mcp-config") + 1]);
  assert.deepEqual(mcp, {
    mcpServers: {
      winch: {
        command: "/bin/winch",
        args: ["serve", "--mcp", "stdio"],
        env: {
          WINCH_HARNESS: "claude",
          WINCH_AGENT: "atlas",
          WINCH_CONSUMER_ID: "claude:host",
          WINCH_EXECUTOR_ID: "exec-1",
        },
      },
    },
  });
  assert.equal(buildHeadlessArgs({ frame: { message: "x" }, harness: "claude" }).includes("--resume"), false);
});

test("buildWakeEnv carries wake context and strips stale WINCH_SESSION", () => {
  const env = buildWakeEnv({
    frame: {
      agent: "atlas",
      itemId: "TASK-1",
      admissionId: "ADM-1",
      attemptNo: 2,
      sessionId: "WS-1",
      externalSessionId: "sess-old",
    },
    harness: "claude",
    consumerId: "claude:host",
    executorId: "exec-1",
    baseEnv: { PATH: "/bin", WINCH_SESSION: "stale" },
  });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.WINCH_HARNESS, "claude");
  assert.equal(env.WINCH_AGENT, "atlas");
  assert.equal(env.WINCH_CONSUMER_ID, "claude:host");
  assert.equal(env.WINCH_EXECUTOR_ID, "exec-1");
  assert.equal(env.WINCH_CLAUDE_WAKE_SESSION_ID, "WS-1");
  assert.equal(env.WINCH_CLAUDE_WAKE_OLD_EXTERNAL_ID, "sess-old");
  assert.equal(env.WINCH_CLAUDE_WAKE_ITEM_ID, "TASK-1");
  assert.equal(env.WINCH_CLAUDE_WAKE_ADMISSION_ID, "ADM-1");
  assert.equal(env.WINCH_CLAUDE_WAKE_ATTEMPT_NO, "2");
  assert.equal("WINCH_SESSION" in env, false);

  const cleaned = buildWakeEnv({
    frame: { agent: "atlas" },
    harness: "custom",
    baseEnv: {
      WINCH_AGENT: "stale",
      WINCH_WAKE_ITEM_ID: "STALE",
      WINCH_WAKE_ATTEMPT_NO: "9",
      WINCH_CLAUDE_WAKE_ITEM_ID: "STALE-CLAUDE",
      WINCH_CLAUDE_WAKE_ADMISSION_ID: "STALE-ADM",
      WINCH_CLAUDE_WAKE_ATTEMPT_NO: "9",
    },
  });
  assert.equal(cleaned.WINCH_HARNESS, "custom");
  assert.equal(cleaned.WINCH_AGENT, "atlas");
  assert.equal(cleaned.WINCH_WAKE_ITEM_ID, undefined);
  assert.equal(cleaned.WINCH_WAKE_ATTEMPT_NO, undefined);
  assert.equal(cleaned.WINCH_CLAUDE_WAKE_ITEM_ID, undefined);
  assert.equal(cleaned.WINCH_CLAUDE_WAKE_ADMISSION_ID, undefined);
  assert.equal(cleaned.WINCH_CLAUDE_WAKE_ATTEMPT_NO, undefined);
  const noAgent = buildWakeEnv({ frame: {}, baseEnv: { WINCH_AGENT: "stale" } });
  assert.equal(noAgent.WINCH_AGENT, undefined);
});

test("a resume wake passes --resume and reports headless usage and settle", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-runner-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.jsonl");
  const bin = fakeBin(dir, [
    'import { appendFileSync } from "node:fs";',
    "appendFileSync(process.env.TRACE, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + \"\\n\");",
    'console.log(JSON.stringify({ type: "result", subtype: "success", uuid: "u-1", session_id: "sess-old", total_cost_usd: 1.25, usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 3 }, modelUsage: { "claude-opus": {} } }));',
  ].join("\n"));
  const { calls, fetchImpl } = recorder();
  try {
    const runner = createWakeRunner({
      harness: "claude",
      consumerId: "claude:host",
      executorId: "exec-1",
      dispatchUrl: "http://dispatch",
      token: "mgmt",
      claudeBin: bin,
      winchBin: "/bin/winch",
      stateDir,
      logger: null,
      fetchImpl,
      baseEnv: { ...process.env, TRACE: trace, WINCH_SESSION: "stale" },
    });
    const outcome = await withHold(() => runner.wake({
      kind: "resume",
      agent: "atlas",
      message: "Resume TASK-1",
      itemId: "TASK-1",
      attemptId: "att-1",
      attemptNo: 2,
      sessionId: "WS-1",
      externalSessionId: "sess-old",
      recoveredSessionKey: "claude:atlas:sess-old",
    }));
    assert.equal(outcome.code, 0);
    assert.equal(outcome.fellBack, false);

    const entries = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry.args[entry.args.indexOf("--resume") + 1], "sess-old");
    assert.equal(entry.args.at(-1), "Resume TASK-1");
    assert.equal(entry.env.WINCH_HARNESS, "claude");
    assert.equal(entry.env.WINCH_AGENT, "atlas");
    assert.equal(entry.env.WINCH_CLAUDE_WAKE_SESSION_ID, "WS-1");
    assert.equal(entry.env.WINCH_CLAUDE_WAKE_OLD_EXTERNAL_ID, "sess-old");
    assert.equal(entry.env.WINCH_CLAUDE_WAKE_ITEM_ID, "TASK-1");
    assert.equal(entry.env.WINCH_CLAUDE_WAKE_ATTEMPT_NO, "2");
    assert.equal("WINCH_SESSION" in entry.env, false);

    const usage = calls.filter((c) => c.url === "http://dispatch/usage");
    assert.equal(usage.length, 1);
    assert.equal(usage[0].init.headers.authorization, "Bearer mgmt");
    assert.deepEqual(usage[0].body, {
      sessionKey: "claude:atlas:sess-old",
      turnRef: "u-1",
      usage: { model: "claude-opus", tokensIn: 50, tokensOut: 20, cacheRead: 3, costUsd: 1.25 },
    });
    const settle = calls.filter((c) => c.url === "http://dispatch/dispatch/notify");
    assert.equal(settle.length, 1);
    assert.equal(settle[0].body.type, "settle");
    assert.equal(settle[0].body.itemId, "TASK-1");
    assert.equal(settle[0].body.attemptId, "att-1");
    assert.equal(settle[0].body.attemptNo, 2);
    assert.equal(settle[0].body.consumerId, "claude:host");
    assert.deepEqual(readdirSync(path.join(stateDir, "claude-wakes")), [], "wake record removed on exit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fresh fallback runs only on the explicit invalid-resume signal", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-runner-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.jsonl");
  const bin = fakeBin(dir, [
    'import { appendFileSync } from "node:fs";',
    "appendFileSync(process.env.TRACE, JSON.stringify(process.argv.slice(2)) + \"\\n\");",
    'const resumed = process.argv.includes("--resume");',
    "if (resumed) { process.stderr.write(\"No conversation found with session ID: sess-old\\n\"); process.exit(1); }",
    'console.log(JSON.stringify({ type: "result", subtype: "success", uuid: "u-fresh", session_id: "sess-fresh", total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 5 } }));',
  ].join("\n"));
  const { calls, fetchImpl } = recorder();
  try {
    const runner = createWakeRunner({
      harness: "claude",
      consumerId: "claude:host",
      executorId: "exec-1",
      dispatchUrl: "http://dispatch",
      token: null,
      claudeBin: bin,
      winchBin: "/bin/winch",
      stateDir,
      logger: null,
      fetchImpl,
      baseEnv: { ...process.env, TRACE: trace },
    });
    const outcome = await withHold(() => runner.wake({
      kind: "resume",
      agent: "atlas",
      message: "Resume TASK-2",
      itemId: "TASK-2",
      attemptId: "att-2",
      sessionId: "WS-2",
      externalSessionId: "sess-old",
      recoveredSessionKey: "claude:atlas:WS-KEY",
    }));
    assert.equal(outcome.fellBack, true);
    assert.equal(outcome.code, 0);
    const spawned = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(spawned.length, 2);
    assert.equal(spawned[0][spawned[0].indexOf("--resume") + 1], "sess-old");
    assert.equal(spawned[1].includes("--resume"), false);
    const usage = calls.filter((c) => c.url === "http://dispatch/usage");
    assert.equal(usage.length, 1);
    assert.deepEqual(usage[0].body, {
      sessionKey: "claude:atlas:WS-KEY",
      turnRef: "u-fresh",
      usage: { model: null, tokensIn: 10, tokensOut: 5, cacheRead: null, costUsd: 0.5 },
    });
    const settle = calls.filter((c) => c.url === "http://dispatch/dispatch/notify");
    assert.equal(settle.length, 1, "one settle across both attempts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a generic non-zero exit does not fall back fresh and still settles", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-runner-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.txt");
  const bin = fakeBin(dir, [
    'import { appendFileSync } from "node:fs";',
    'appendFileSync(process.env.TRACE, "run\\n");',
    'process.stderr.write("rate limit exceeded\\n");',
    "process.exit(2);",
  ].join("\n"));
  const { calls, fetchImpl } = recorder();
  try {
    const runner = createWakeRunner({
      harness: "claude",
      consumerId: "claude:host",
      executorId: "exec-1",
      dispatchUrl: "http://dispatch",
      claudeBin: bin,
      stateDir,
      logger: null,
      fetchImpl,
      baseEnv: { ...process.env, TRACE: trace },
    });
    await assert.rejects(
      withHold(() => runner.wake({
        kind: "resume",
        agent: "atlas",
        message: "Resume TASK-3",
        itemId: "TASK-3",
        attemptId: "att-3",
        sessionId: "WS-3",
        externalSessionId: "sess-old",
      })),
      /claude exited 2/,
    );
    assert.equal(readFileSync(trace, "utf8"), "run\n", "single spawn, no fresh fallback");
    assert.equal(calls.filter((c) => c.url === "http://dispatch/usage").length, 0);
    assert.equal(calls.filter((c) => c.url === "http://dispatch/dispatch/notify").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resumed cumulative cost reports only the delta per Claude session", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-runner-"));
  const stateDir = path.join(dir, "state");
  const bin = fakeBin(dir, [
    'import { writeFileSync, readFileSync, existsSync } from "node:fs";',
    "const file = process.env.COST_FILE;",
    "const total = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 1.0;",
    "writeFileSync(file, String(total));",
    'console.log(JSON.stringify({ type: "result", subtype: "success", uuid: "u-" + total, session_id: "sess-cost", total_cost_usd: total, usage: { input_tokens: 1, output_tokens: 1 } }));',
  ].join("\n"));
  const costFile = path.join(dir, "cost.txt");
  const bin2 = fakeBin(dir, [
    'import { writeFileSync, readFileSync, existsSync } from "node:fs";',
    "const file = process.env.COST_FILE;",
    "const total = existsSync(file) ? Number(readFileSync(file, 'utf8')) + 0.4 : 1.0;",
    "writeFileSync(file, String(total));",
    'console.log(JSON.stringify({ type: "result", subtype: "success", uuid: "u-" + total, session_id: "sess-cost", total_cost_usd: total, usage: { input_tokens: 1, output_tokens: 1 } }));',
  ].join("\n"), "fake-claude2.mjs");
  const { calls, fetchImpl } = recorder();
  try {
    const runner = createWakeRunner({
      harness: "claude",
      consumerId: "claude:host",
      executorId: "exec-1",
      dispatchUrl: "http://dispatch",
      claudeBin: bin,
      stateDir,
      logger: null,
      fetchImpl,
      baseEnv: { ...process.env, COST_FILE: costFile },
    });
    const frame = { kind: "resume", agent: "atlas", message: "Resume TASK-4", itemId: "TASK-4", externalSessionId: "sess-cost", sessionId: "WS-4" };
    await withHold(() => runner.wake(frame));
    let usage = calls.filter((c) => c.url === "http://dispatch/usage");
    assert.equal(usage.length, 1);
    assert.equal(usage[0].body.usage.costUsd, 1.0);

    const runner2 = createWakeRunner({
      harness: "claude",
      consumerId: "claude:host",
      executorId: "exec-1",
      dispatchUrl: "http://dispatch",
      claudeBin: bin2,
      stateDir,
      logger: null,
      fetchImpl,
      baseEnv: { ...process.env, COST_FILE: costFile },
    });
    await withHold(() => runner2.wake(frame));
    usage = calls.filter((c) => c.url === "http://dispatch/usage");
    assert.equal(usage.length, 2);
    assert.ok(Math.abs(usage[1].body.usage.costUsd - 0.4) < 1e-9);
    assert.ok(Math.abs(JSON.parse(readFileSync(path.join(stateDir, "claude-wake-usage.json"), "utf8"))["sess-cost"] - 1.4) < 1e-9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reapOrphans skips live sidecar owners, drops dead records and kills owned mismatches", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-runner-"));
  const stateDir = path.join(dir, "state");
  const wakeDir = path.join(stateDir, "claude-wakes");
  mkdirSync(wakeDir, { recursive: true });
  const deadOwner = await deadPid();
  const deadChild = await deadPid();
  const bin = fakeBin(dir, "setInterval(() => {}, 1000);\n");
  const orphan = spawn(bin, ["-p", "--permission-prompt-tool", "mcp__winch__permission_prompt", "Claim task TASK-ORPHAN"], {
    detached: true,
    stdio: "ignore",
  });
  try {
    await sleep(150);
    writeFileSync(path.join(wakeDir, `wake-${process.pid}-live.json`), JSON.stringify({
      pid: 12345, ownerPid: process.pid, agent: "atlas", itemId: "TASK-LIVE",
    }));
    writeFileSync(path.join(wakeDir, `wake-${deadOwner}-${deadChild}.json`), JSON.stringify({
      pid: deadChild, ownerPid: deadOwner, agent: "atlas", itemId: "TASK-DEAD",
    }));
    writeFileSync(path.join(wakeDir, `wake-${deadOwner}-${orphan.pid}.json`), JSON.stringify({
      pid: orphan.pid, ownerPid: deadOwner, agent: "atlas", itemId: "TASK-ORPHAN",
    }));
    const pidAlive = (pid) => {
      try { process.kill(pid, 0); return true; } catch (err) { return err?.code === "EPERM"; }
    };
    const commandOf = (pid) => pid === process.pid
      ? "node /x/sidecar.js"
      : execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const runner = createWakeRunner({ stateDir, logger: null, alive: pidAlive, commandOf });
    assert.equal(runner.reapOrphans(), 1);
    await once(orphan, "exit");
    assert.equal(existsSync(path.join(wakeDir, `wake-${process.pid}-live.json`)), true);
    assert.equal(existsSync(path.join(wakeDir, `wake-${deadOwner}-${deadChild}.json`)), false);
    assert.equal(existsSync(path.join(wakeDir, `wake-${deadOwner}-${orphan.pid}.json`)), false);
  } finally {
    try { orphan.kill("SIGKILL"); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});


test("a wake spawns the child in the frame cwd and records it", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-runner-"));
  const stateDir = path.join(dir, "state");
  const cwd = path.join(dir, "checkout");
  mkdirSync(cwd);
  const trace = path.join(dir, "trace.jsonl");
  const bin = fakeBin(dir, [
    'import { appendFileSync } from "node:fs";',
    "appendFileSync(process.env.TRACE, JSON.stringify({ cwd: process.cwd() }) + \"\\n\");",
    'console.log(JSON.stringify({ type: "result", subtype: "success", uuid: "u-cwd", session_id: "sess-cwd", total_cost_usd: 0.1, usage: { input_tokens: 1, output_tokens: 1 } }));',
  ].join("\n"));
  const { fetchImpl } = recorder();
  try {
    const runner = createWakeRunner({
      harness: "claude",
      consumerId: "claude:host",
      executorId: "exec-1",
      dispatchUrl: "http://dispatch",
      claudeBin: bin,
      stateDir,
      logger: null,
      fetchImpl,
      baseEnv: { ...process.env, TRACE: trace },
    });
    await withHold(() => runner.wake({
      agent: "atlas",
      message: "Claim task TASK-CWD",
      sessionKey: "TASK-CWD",
      itemId: "TASK-CWD",
      admissionId: "ADM-CWD",
      attemptNo: 1,
      cwd,
    }));
    const [entry] = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(entry.cwd, realpathSync(cwd));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
