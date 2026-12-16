// A wake with a workspace must reach the agent turn from inside that
// workspace. The spawned process cwd alone is not enough: OpenClaw resolves the
// run cwd from the session entry, so the wake session is created with the
// workspace before the CLI starts the turn on that key.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildWake, createOpenClawWake, isInvalidSessionSignal, rebindWakeAlias } from "../../../../../../plugins/adapters/openclaw/winch/wake.js";

function fakeCli(dir) {
  const file = path.join(dir, "fake-openclaw.mjs");
  writeFileSync(file, `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(process.env.WAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
`);
  chmodSync(file, 0o755);
  return file;
}

function awake(record) {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      try {
        resolve(JSON.parse(readFileSync(record, "utf8")));
        clearInterval(timer);
      } catch {}
    }, 25);
  });
}

test("a wake places its session in the workspace before starting the turn", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const record = path.join(dir, "record.json");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const calls = [];
  try {
    const wake = buildWake({
      cfg: { dispatchOpenclawBin: fakeCli(dir) },
      logger: null,
      placeSession: (call) => { calls.push(call); },
    });
    process.env.WAKE_RECORD = record;
    const hold = setInterval(() => {}, 25);
    try {
      await wake({ agent: "tester", message: "do the task", sessionKey: "ITM-1", cwd });
      const spawned = await awake(record);
      assert.deepEqual(calls, [{ agent: "tester", key: "agent:tester:winch:ITM-1", cwd }]);
      assert.match(spawned.argv.join(" "), /--session-key agent:tester:winch:ITM-1/);
      assert.equal(spawned.cwd, realpathSync(cwd));
    } finally {
      clearInterval(hold);
      delete process.env.WAKE_RECORD;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed session placement still starts the wake", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const record = path.join(dir, "record.json");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const warnings = [];
  try {
    const wake = buildWake({
      cfg: { dispatchOpenclawBin: fakeCli(dir) },
      logger: { warn: (line) => warnings.push(line) },
      placeSession: () => Promise.reject(new Error("no admin scope")),
    });
    process.env.WAKE_RECORD = record;
    const hold = setInterval(() => {}, 25);
    try {
      await wake({ agent: "tester", message: "do the task", sessionKey: "ITM-2", cwd });
      const spawned = await awake(record);
      assert.match(spawned.argv.join(" "), /--session-key agent:tester:winch:ITM-2/);
      assert.match(warnings[0], /not placed in .*: no admin scope/);
    } finally {
      clearInterval(hold);
      delete process.env.WAKE_RECORD;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wake without a workspace creates no session", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const record = path.join(dir, "record.json");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const calls = [];
  try {
    const wake = buildWake({
      cfg: { dispatchOpenclawBin: fakeCli(dir) },
      logger: null,
      placeSession: (call) => { calls.push(call); },
    });
    process.env.WAKE_RECORD = record;
    const hold = setInterval(() => {}, 25);
    try {
      await wake({ agent: "tester", message: "do the task", sessionKey: "ITM-3" });
      const spawned = await awake(record);
      assert.deepEqual(calls, []);
      assert.match(spawned.argv.join(" "), /--session-key agent:tester:winch:ITM-3/);
    } finally {
      clearInterval(hold);
      delete process.env.WAKE_RECORD;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

async function withHold(fn) {
  const hold = setInterval(() => {}, 25);
  try { return await fn(); } finally { clearInterval(hold); }
}

function fakeEntry(dir) {
  const file = path.join(dir, "fake-openclaw.mjs");
  writeFileSync(file, [
    `#!${process.execPath}`,
    'import { appendFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    'const key = args[args.indexOf("--session-key") + 1];',
    "appendFileSync(process.env.TRACE, JSON.stringify({",
    "  args,",
    "  env: {",
    "    WINCH_AGENT: process.env.WINCH_AGENT,",
    "    WINCH_WAKE_SESSION_ID: process.env.WINCH_WAKE_SESSION_ID,",
    "    WINCH_WAKE_OLD_EXTERNAL_ID: process.env.WINCH_WAKE_OLD_EXTERNAL_ID,",
    "    WINCH_WAKE_ITEM_ID: process.env.WINCH_WAKE_ITEM_ID,",
    "    OPENCLAW_SERVICE_KIND: process.env.OPENCLAW_SERVICE_KIND,",
    "  },",
    "}) + \"\\n\");",
    "if (process.env.FAIL_KEYS && key.includes(process.env.FAIL_KEYS)) {",
    '  process.stderr.write("Error: session not found: " + key + "\\n");',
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

test("start wake spawns a fresh deterministic session key and strips gateway markers", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-openclaw-wake-"));
  const trace = path.join(dir, "trace.jsonl");
  try {
    await withEnv({ TRACE: trace, OPENCLAW_SERVICE_KIND: "gateway", FAIL_KEYS: undefined, EXIT_CODE: undefined }, async () => {
      const wake = createOpenClawWake({ entry: fakeEntry(dir), harness: "openclaw", logger: null });
      const out = await withHold(() => wake({ agent: "worker", message: "Claim task TASK-1", sessionKey: "TASK-1", itemId: "TASK-1" }));
      assert.deepEqual(out, { code: 0, sessionKey: "agent:worker:winch:TASK-1", fellBack: false });
      const [entry] = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(entry.args[entry.args.indexOf("--session-key") + 1], "agent:worker:winch:TASK-1");
      assert.equal(entry.args[entry.args.indexOf("--agent") + 1], "worker");
      assert.equal(entry.args[entry.args.indexOf("--message") + 1], "Claim task TASK-1");
      assert.equal(entry.env.WINCH_AGENT, "worker");
      assert.equal(entry.env.WINCH_WAKE_ITEM_ID, "TASK-1");
      assert.equal(entry.env.OPENCLAW_SERVICE_KIND, undefined);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resume wake reuses the stored native session key without rebinding", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-openclaw-wake-"));
  const trace = path.join(dir, "trace.jsonl");
  const fetches = [];
  try {
    await withEnv({ TRACE: trace, OPENCLAW_SERVICE_KIND: undefined, FAIL_KEYS: undefined, EXIT_CODE: undefined }, async () => {
      const wake = createOpenClawWake({
        entry: fakeEntry(dir),
        harness: "openclaw",
        logger: null,
        fetchImpl: async (url, init) => { fetches.push({ url, init }); return { ok: true, status: 200 }; },
      });
      const out = await withHold(() => wake({
        kind: "resume",
        agent: "worker",
        message: "Resume TASK-2",
        itemId: "TASK-2",
        sessionKey: "TASK-2",
        sessionId: "WS-2",
        externalSessionId: "agent:worker:winch:native-2",
      }));
      assert.equal(out.sessionKey, "agent:worker:winch:native-2");
      assert.equal(out.fellBack, false);
      assert.equal(fetches.length, 0);
      const [entry] = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(entry.args[entry.args.indexOf("--session-key") + 1], "agent:worker:winch:native-2");
      assert.equal(entry.env.WINCH_WAKE_SESSION_ID, "WS-2");
      assert.equal(entry.env.WINCH_WAKE_OLD_EXTERNAL_ID, "agent:worker:winch:native-2");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit missing-session signal falls back fresh and rebinds the alias first", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-openclaw-wake-"));
  const trace = path.join(dir, "trace.jsonl");
  const fetches = [];
  try {
    await withEnv({ TRACE: trace, OPENCLAW_SERVICE_KIND: undefined, FAIL_KEYS: "oldkey", EXIT_CODE: undefined }, async () => {
      const wake = createOpenClawWake({
        entry: fakeEntry(dir),
        harness: "openclaw",
        logger: null,
        nonce: () => "n1",
        baseUrl: "http://dispatch.test",
        token: "mgmt",
        fetchImpl: async (url, init) => { fetches.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
      });
      const out = await withHold(() => wake({
        kind: "resume",
        agent: "worker",
        message: "Resume TASK-3",
        itemId: "TASK-3",
        sessionKey: "TASK-3",
        sessionId: "WS-3",
        externalSessionId: "agent:worker:winch:oldkey",
      }));
      assert.equal(out.fellBack, true);
      assert.equal(out.sessionKey, "agent:worker:winch:TASK-3:fresh:n1");
      const entries = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(entries.length, 2);
      assert.equal(entries[0].args[entries[0].args.indexOf("--session-key") + 1], "agent:worker:winch:oldkey");
      assert.equal(entries[1].args[entries[1].args.indexOf("--session-key") + 1], "agent:worker:winch:TASK-3:fresh:n1");
      assert.equal(fetches.length, 1);
      assert.equal(fetches[0].url, "http://dispatch.test/dispatch/rebind");
      assert.equal(fetches[0].init.headers.authorization, "Bearer mgmt");
      assert.deepEqual(fetches[0].body, {
        sessionId: "WS-3",
        harness: "openclaw",
        agentId: "worker",
        externalSessionId: "agent:worker:winch:TASK-3:fresh:n1",
        oldExternalSessionId: "agent:worker:winch:oldkey",
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a generic non-zero exit never falls back fresh or rebinds", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-openclaw-wake-"));
  const trace = path.join(dir, "trace.jsonl");
  const fetches = [];
  try {
    await withEnv({ TRACE: trace, OPENCLAW_SERVICE_KIND: undefined, FAIL_KEYS: undefined, EXIT_CODE: "2" }, async () => {
      const wake = createOpenClawWake({
        entry: fakeEntry(dir),
        harness: "openclaw",
        logger: null,
        maxAttempts: 1,
        fetchImpl: async (url, init) => { fetches.push({ url, init }); return { ok: true, status: 200 }; },
      });
      await assert.rejects(
        withHold(() => wake({
          kind: "resume",
          agent: "worker",
          message: "Resume TASK-4",
          itemId: "TASK-4",
          sessionKey: "TASK-4",
          sessionId: "WS-4",
          externalSessionId: "agent:worker:winch:native-4",
        })),
        /exit 2/,
      );
      assert.equal(readFileSync(trace, "utf8").trim().split("\n").length, 1);
      assert.equal(fetches.length, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid-session patterns are explicit and rebind needs a winch session id", async () => {
  assert.equal(isInvalidSessionSignal("Error: session not found: key"), true);
  assert.equal(isInvalidSessionSignal("no such thing"), false);
  const fetched = [];
  const ok = await rebindWakeAlias({
    sessionId: null, harness: "openclaw", agentId: "worker", externalSessionId: "k",
    fetchImpl: async (...args) => { fetched.push(args); return { ok: true }; },
  });
  assert.equal(ok, false);
  assert.equal(fetched.length, 0);
});
