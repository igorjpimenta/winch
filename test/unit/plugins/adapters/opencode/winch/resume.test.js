// resume.test.js — OpenCode native-session resume, explicit invalid-session
// fresh fallback and wake alias rebind before identity stamping.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWinchHooks } from "../../../../../../plugins/adapters/opencode/winch/hooks.js";
import { createWakeRunner } from "../../../../../../plugins/adapters/opencode/winch/index.js";
import {
  buildWakeArgs,
  buildWakeEnv,
  isInvalidSessionSignal,
  rebindWakeAlias,
} from "../../../../../../plugins/adapters/opencode/winch/resume.js";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("WINCH_")) delete process.env[key];
}

async function withHold(fn) {
  const hold = setInterval(() => {}, 25);
  try { return await fn(); } finally { clearInterval(hold); }
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function fakeOpenCode(dir) {
  const file = path.join(dir, "fake-opencode.mjs");
  writeFileSync(file, [
    `#!${process.execPath}`,
    'import { appendFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    "appendFileSync(process.env.TRACE, JSON.stringify({",
    "  args,",
    "  env: {",
    "    WINCH_AGENT: process.env.WINCH_AGENT,",
    "    WINCH_WAKE_SESSION_ID: process.env.WINCH_WAKE_SESSION_ID,",
    "    WINCH_WAKE_OLD_EXTERNAL_ID: process.env.WINCH_WAKE_OLD_EXTERNAL_ID,",
    "    WINCH_WAKE_ITEM_ID: process.env.WINCH_WAKE_ITEM_ID,",
    "    WINCH_WAKE_ADMISSION_ID: process.env.WINCH_WAKE_ADMISSION_ID,",
    "    WINCH_WAKE_ATTEMPT_NO: process.env.WINCH_WAKE_ATTEMPT_NO,",
    "    WINCH_DISPATCH_ENABLED: process.env.WINCH_DISPATCH_ENABLED,",
    "  },",
    "}) + \"\\n\");",
    "const sessionIndex = args.indexOf(\"--session\");",
    "if (process.env.FAIL_SESSION && sessionIndex >= 0 && args[sessionIndex + 1].includes(process.env.FAIL_SESSION)) {",
    '  process.stderr.write("Error: No conversation found with session ID: " + args[sessionIndex + 1] + "\\n");',
    "  process.exit(1);",
    "}",
    "if (process.env.EXIT_CODE) {",
    '  process.stderr.write("boom\\n");',
    "  process.exit(Number(process.env.EXIT_CODE));",
    "}",
    "process.exit(0);",
  ].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

test("buildWakeArgs passes --session only when resuming and env carries wake context", () => {
  assert.deepEqual(buildWakeArgs({ agent: "worker", message: "Claim TASK-1" }), ["run", "--agent", "worker", "Claim TASK-1"]);
  assert.deepEqual(
    buildWakeArgs({ agent: "worker", message: "Resume TASK-1", sessionId: "sess-old" }),
    ["run", "--agent", "worker", "--session", "sess-old", "Resume TASK-1"],
  );
  const env = buildWakeEnv({
    frame: {
      agent: "worker", sessionId: "WS-1", externalSessionId: "sess-old",
      itemId: "TASK-1", admissionId: "ADM-1", attemptNo: 2,
    },
    baseEnv: { PATH: "/bin", WINCH_DISPATCH_ENABLED: "1" },
  });
  assert.equal(env.WINCH_DISPATCH_ENABLED, "0");
  assert.equal(env.WINCH_AGENT, "worker");
  assert.equal(env.WINCH_WAKE_SESSION_ID, "WS-1");
  assert.equal(env.WINCH_WAKE_OLD_EXTERNAL_ID, "sess-old");
  assert.equal(env.WINCH_WAKE_ITEM_ID, "TASK-1");
  assert.equal(env.WINCH_WAKE_ADMISSION_ID, "ADM-1");
  assert.equal(env.WINCH_WAKE_ATTEMPT_NO, "2");

  const cleared = buildWakeEnv({
    frame: { agent: "worker" },
    harness: "custom-harness",
    baseEnv: {
      WINCH_AGENT: "stale-agent",
      WINCH_WAKE_ITEM_ID: "STALE-ITEM",
      WINCH_WAKE_SESSION_ID: "STALE-SESSION",
      WINCH_WAKE_OLD_EXTERNAL_ID: "STALE-EXTERNAL",
      WINCH_WAKE_ADMISSION_ID: "STALE-ADM",
      WINCH_WAKE_ATTEMPT_NO: "9",
    },
  });
  assert.equal(cleared.WINCH_HARNESS, "custom-harness");
  assert.equal(cleared.WINCH_AGENT, "worker");
  assert.equal(cleared.WINCH_WAKE_ITEM_ID, undefined);
  assert.equal(cleared.WINCH_WAKE_SESSION_ID, undefined);
  assert.equal(cleared.WINCH_WAKE_OLD_EXTERNAL_ID, undefined);
  assert.equal(cleared.WINCH_WAKE_ADMISSION_ID, undefined);
  assert.equal(cleared.WINCH_WAKE_ATTEMPT_NO, undefined);
  const noAgent = buildWakeEnv({ frame: {}, baseEnv: { WINCH_AGENT: "stale-agent" } });
  assert.equal(noAgent.WINCH_AGENT, undefined);
});

test("rebindWakeAlias posts the replacement id with auth and dedupes retries", async () => {
  const calls = [];
  const env = {
    WINCH_WAKE_SESSION_ID: "WS-9",
    WINCH_WAKE_OLD_EXTERNAL_ID: "ses_old",
    WINCH_DISPATCH_URL: "http://dispatch.test/",
    WINCH_DISPATCH_TOKEN: "mgmt",
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  const seen = new Set();
  const body = await rebindWakeAlias({ sessionID: "ses_new", agent: "worker", harness: "opencode", env, seen, fetchImpl });
  assert.deepEqual(body, {
    sessionId: "WS-9", harness: "opencode", agentId: "worker",
    externalSessionId: "ses_new", oldExternalSessionId: "ses_old",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://dispatch.test/dispatch/rebind");
  assert.equal(calls[0].init.headers.authorization, "Bearer mgmt");
  assert.equal(await rebindWakeAlias({ sessionID: "ses_new", agent: "worker", harness: "opencode", env, seen, fetchImpl }), null);
  assert.equal(calls.length, 1, "same session id is rebound once");

  const retrySeen = new Set();
  let fail = true;
  const retryFetch = async (url, init) => {
    calls.push({ url, init });
    if (fail) { fail = false; throw new Error("down"); }
    return { ok: true, status: 200 };
  };
  assert.equal(await rebindWakeAlias({ sessionID: "ses_x", agent: "worker", harness: "opencode", env, seen: retrySeen, fetchImpl: retryFetch, logger: null }), null);
  assert.ok(await rebindWakeAlias({ sessionID: "ses_x", agent: "worker", harness: "opencode", env, seen: retrySeen, fetchImpl: retryFetch, logger: null }));
  assert.equal(await rebindWakeAlias({ sessionID: "ses_x", agent: "worker", harness: "opencode", env: {}, seen: new Set(), fetchImpl, logger: null }), null);
});

test("hooks await the wake rebind before stamping the tool call", async () => {
  const order = [];
  const hooks = createWinchHooks({
    harness: "opencode",
    rebind: async ({ sessionID, agent }) => {
      await Promise.resolve();
      order.push(`rebind:${sessionID}:${agent}`);
    },
  });
  await hooks["chat.message"]({ sessionID: "ses_new", agent: "worker" });
  order.push("message-done");
  const output = { args: { taskId: "TASK-1" } };
  await hooks["tool.execute.before"]({ tool: "winch__backlog_claim", sessionID: "ses_new" }, output);
  order.push("stamp:" + output.args.winch_session + ":" + output.args.winch_agent);
  assert.deepEqual(order, [
    "rebind:ses_new:worker",
    "message-done",
    "rebind:ses_new:worker",
    "stamp:ses_new:worker",
  ]);
});

test("resume wake passes --session and rebinds fresh fallback only on explicit signal", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-opencode-resume-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.jsonl");
  try {
    await withEnv({
      OPENCODE_BIN: fakeOpenCode(dir),
      TRACE: trace,
      Fail: undefined,
      FAIL_SESSION: "ses_old",
      EXIT_CODE: undefined,
    }, async () => {
      const runner = createWakeRunner({ logger: null, stateDir });
      const out1 = await withHold(() => runner.wake({
        kind: "resume", agent: "worker", message: "Resume TASK-1", itemId: "TASK-1",
        attemptId: "ATT-1", sessionId: "WS-1", externalSessionId: "ses_old",
      }));
      assert.equal(out1.fellBack, true);
      const entries = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(entries.length, 2);
      assert.equal(entries[0].args[entries[0].args.indexOf("--session") + 1], "ses_old");
      assert.equal(entries[1].args.includes("--session"), false);
      for (const entry of entries) {
        assert.equal(entry.env.WINCH_AGENT, "worker");
        assert.equal(entry.env.WINCH_WAKE_SESSION_ID, "WS-1");
        assert.equal(entry.env.WINCH_WAKE_OLD_EXTERNAL_ID, "ses_old");
        assert.equal(entry.env.WINCH_WAKE_ITEM_ID, "TASK-1");
        assert.equal(entry.env.WINCH_DISPATCH_ENABLED, "0");
      }

      const trace2 = path.join(dir, "trace2.jsonl");
      await withEnv({ OPENCODE_BIN: fakeOpenCode(dir), TRACE: trace2, FAIL_SESSION: undefined, EXIT_CODE: undefined }, async () => {
        const runner2 = createWakeRunner({ logger: null, stateDir });
        const out2 = await withHold(() => runner2.wake({
          kind: "resume", agent: "worker", message: "Resume TASK-2", itemId: "TASK-2",
          sessionId: "WS-2", externalSessionId: "ses_native",
        }));
        assert.equal(out2.fellBack, false);
        const only = readFileSync(trace2, "utf8").trim().split("\n").map((l) => JSON.parse(l));
        assert.equal(only.length, 1);
        assert.equal(only[0].args[only[0].args.indexOf("--session") + 1], "ses_native");
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generic non-zero exit never falls back fresh", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-opencode-resume-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.jsonl");
  try {
    await withEnv({
      OPENCODE_BIN: fakeOpenCode(dir),
      TRACE: trace,
      FAIL_SESSION: undefined,
      EXIT_CODE: "2",
    }, async () => {
      const runner = createWakeRunner({ logger: null, stateDir });
      await assert.rejects(
        withHold(() => runner.wake({
          kind: "resume", agent: "worker", message: "Resume TASK-3", itemId: "TASK-3",
          sessionId: "WS-3", externalSessionId: "ses_native",
        })),
        /exit 2/,
      );
      assert.equal(readFileSync(trace, "utf8").trim().split("\n").length, 1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid-session matching is explicit", () => {
  assert.equal(isInvalidSessionSignal("Error: No conversation found with session ID: x"), true);
  assert.equal(isInvalidSessionSignal("Failed to resume session"), true);
  assert.equal(isInvalidSessionSignal("Error: session not found: x"), false);
  assert.equal(isInvalidSessionSignal("network timeout"), false);
});
