import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWakeRunner } from "../../../../../../plugins/adapters/opencode/winch/index.js";
import { createWinchHooks } from "../../../../../../plugins/adapters/opencode/winch/hooks.js";
import { isWinchTool, stampWinchIdentity, stampWinchEvent } from "../../../../../../plugins/adapters/opencode/winch/identity.js";

// The login session exports WINCH_* to the adapters (launchd user domain);
// these tests assert the plugin's defaults, so strip them for this process.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("WINCH_")) delete process.env[key];
}

test("matches winch tools only", () => {
  assert.equal(isWinchTool("winch__backlog_claim"), true);
  assert.equal(isWinchTool("mcp__winch__backlog_get"), true);
  assert.equal(isWinchTool("read"), false);
  assert.equal(isWinchTool(null), false);
});

test("stamps the session and the known agent", () => {
  const output = { args: { taskId: "TASK-1" } };
  assert.equal(stampWinchIdentity({ tool: "winch__backlog_claim", sessionID: "ses_1" }, output, { agent: "builder" }), true);
  assert.deepEqual(output.args, { taskId: "TASK-1", winch_agent: "builder", winch_session: "ses_1", winch_consumer: "", winch_instance: "" });
});

test("overwrites a model-supplied identity pair", () => {
  const output = { args: { winch_agent: "forged", winch_session: "forged" } };
  stampWinchIdentity({ tool: "winch__backlog_claim", sessionID: "ses_2" }, output, { agent: "builder" });
  assert.deepEqual(output.args, { winch_agent: "builder", winch_session: "ses_2", winch_consumer: "", winch_instance: "" });
});

test("leaves non-winch calls untouched", () => {
  const output = { args: { path: "x" } };
  assert.equal(stampWinchIdentity({ tool: "read", sessionID: "ses_1" }, output, { agent: "builder" }), false);
  assert.deepEqual(output.args, { path: "x" });
});

test("hooks learn the agent from chat events and stamp the tool call", async () => {
  const hooks = createWinchHooks();
  await hooks["chat.message"]({ sessionID: "ses_9", agent: "docs" });
  const output = { args: {} };
  await hooks["tool.execute.before"]({ tool: "winch__backlog_get", sessionID: "ses_9" }, output);
  assert.deepEqual(output.args, { winch_agent: "docs", winch_session: "ses_9", winch_consumer: "", winch_instance: "" });
});

test("chat.params also teaches the agent", async () => {
  const hooks = createWinchHooks();
  await hooks["chat.params"]({ sessionID: "ses_10", agent: "qa" });
  const output = { args: {} };
  await hooks["tool.execute.before"]({ tool: "winch__backlog_get", sessionID: "ses_10" }, output);
  assert.equal(output.args.winch_agent, "qa");
  assert.equal(output.args.winch_instance, "");
});

test("event stamping writes the same unconditional pair", async () => {
  const event = { tool: "winch_backlog_claim", sessionID: "ses_current", input: { taskId: "TASK-1" } };
  assert.equal(stampWinchEvent(event, "build"), true);
  assert.deepEqual(event.input, { taskId: "TASK-1", winch_agent: "build", winch_session: "ses_current", winch_consumer: "", winch_instance: "" });
  const forged = { tool: "winch_backlog_claim", sessionID: "ses_current", input: { winch_agent: "forged" } };
  stampWinchEvent(forged, "build");
  assert.equal(forged.input.winch_agent, "build");
  assert.equal(stampWinchEvent({ tool: "read", sessionID: "s" }, "build"), false);
});

test("the package exposes both host entrypoints", async () => {
  const mod = await import("../../../../../../plugins/adapters/opencode/winch/index.js");
  const def = mod.default;
  assert.equal(typeof def.setup, "function", "current setup");
  assert.equal(typeof def.server, "function", "legacy server");
  assert.equal(def.id, "winch-opencode");
  const hooks = await def.server();
  assert.equal(typeof hooks["tool.execute.before"], "function");
});

test("an unknown agent blanks a model-supplied pair instead of trusting it", () => {
  const output = { args: { winch_agent: "forged", winch_session: "forged" } };
  stampWinchIdentity({ tool: "winch__backlog_claim", sessionID: "ses_1" }, output, { agent: null });
  assert.deepEqual(output.args, { winch_agent: "", winch_session: "ses_1", winch_consumer: "", winch_instance: "" });
  const event = { tool: "winch_backlog_claim", sessionID: "ses_2", input: { winch_agent: "forged" } };
  stampWinchEvent(event, null);
  assert.equal(event.input.winch_agent, "");
  assert.equal(event.input.winch_session, "ses_2");
  assert.equal(event.input.winch_consumer, "");
  assert.equal(event.input.winch_instance, "");
});

test("usage is reported only for engaged sessions, once per message", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true }; };
  try {
    const hooks = createWinchHooks({ harness: "opencode" });
    const info = {
      id: "msg_9", role: "assistant", finish: "stop", sessionID: "ses_9", agent: "build",
      cost: 0.1, tokens: { input: 1, output: 2 },
    };
    await hooks.event({ event: { type: "message.updated", properties: { info } } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 0, "an unengaged session reports nothing");

    await hooks["tool.execute.before"]({ tool: "winch__backlog_claim", sessionID: "ses_9" }, { args: { taskId: "TASK-9" } });
    await hooks.event({ event: { type: "message.updated", properties: { info } } });
    await hooks.event({ event: { type: "message.updated", properties: { info } } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 1, "one report per message id");
    assert.equal(calls[0].url, "http://127.0.0.1:38293/usage");
    assert.equal(JSON.parse(calls[0].opts.body).sessionKey, "opencode:build:ses_9");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a winch call without an item id does not arm reporting", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true }; };
  try {
    const hooks = createWinchHooks({ harness: "opencode" });
    await hooks["tool.execute.before"]({ tool: "winch__backlog_accept_wake", sessionID: "ses_p" }, { args: { admissionId: "ADM-1", attemptNo: 1 } });
    const info = { id: "msg_p", role: "assistant", finish: "stop", sessionID: "ses_p", agent: "planner", cost: 1, tokens: { input: 1 } };
    await hooks.event({ event: { type: "message.updated", properties: { info } } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 0, "accept_wake alone does not bind an item");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("current setup reports usage from session.step.ended, not message.updated", async () => {
  const { calls, restore } = captureCalls();
  try {
    const mod = await import("../../../../../../plugins/adapters/opencode/winch/index.js");
    const steps = [
      step("ses_current", "msg_current", { input: 10, output: 5, cache: { read: 3, write: 0 } }, 0.2),
      step("ses_current", "msg_current", { input: 10, output: 5, cache: { read: 3, write: 0 } }, 0.2),
      step("ses_stranger", "msg_x", { input: 9, output: 1, cache: { read: 0, write: 0 } }, 0.1),
    ];
    const { ctx, getContextHook, getStampInput } = stepHostCtx(steps);
    const dispose = await mod.default.setup(ctx);
    assert.equal(typeof dispose, "function", "setup returns the cleanup");
    await getContextHook()({ sessionID: "ses_current", agent: "build" });
    await getStampInput()({ tool: "winch__backlog_claim", sessionID: "ses_current", input: { taskId: "TASK-1" } }, { args: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.length, 1, "one report per message id");
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.sessionKey, "opencode:build:ses_current");
    assert.equal(body.usage.model, "acme/reasoner", "model resolved from the session");
    assert.equal(body.usage.cacheRead, 3);
    dispose();
  } finally {
    restore();
  }
});

test("current setup reports gh shell invocations from execute.before", async () => {
  const { calls, restore } = captureCalls();
  try {
    await withEnv({
      WINCH_AGENT: undefined, WINCH_DISPATCH_URL: "http://127.0.0.1:9999", WINCH_DISPATCH_TOKEN: "tok", WINCH_DISPATCH_ENABLED: "0",
    }, async () => {
      await reportGhCall(calls);
    });
  } finally {
    restore();
  }
});

function captureCalls() {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true }; };
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

function step(sessionID, assistantMessageID, tokens, cost) {
  return { type: "session.step.ended", data: { sessionID, assistantMessageID, finish: "stop", tokens, cost } };
}

// A stub host: the subscription yields the given step events; the agent is
// learned the way setup learns it — from the context hook — and the model
// ref comes from the session, which the adapter fetches once.
function stepHostCtx(steps) {
  let stampInput = null;
  let contextHook = null;
  const ctx = {
    options: {},
    session: {
      hook: async (name, cb) => { if (name === "context") contextHook = cb; },
      get: async ({ sessionID }) => {
        assert.equal(sessionID, "ses_current");
        return { model: { providerID: "acme", id: "reasoner" } };
      },
    },
    tool: {
      hook: async (_name, cb) => { stampInput = cb; },
    },
    event: {
      subscribe: async function* ({ types }) {
        assert.deepEqual(types, ["session.step.ended"]);
        for (const event of steps) yield event;
      },
    },
  };
  return { ctx, getContextHook: () => contextHook, getStampInput: () => stampInput };
}

function toolHostCtx() {
  let contextHook = null;
  let toolHook = null;
  const ctx = {
    options: {},
    session: { hook: async (name, cb) => { if (name === "context") contextHook = cb; } },
    tool: { hook: async (name, cb) => { if (name === "execute.before") toolHook = cb; } },
    event: { subscribe: async function* () {} },
  };
  return { ctx, getContextHook: () => contextHook, getToolHook: () => toolHook };
}

async function reportGhCall(calls) {
  const mod = await import("../../../../../../plugins/adapters/opencode/winch/index.js");
  const { ctx, getContextHook, getToolHook } = toolHostCtx();
  const dispose = await mod.default.setup(ctx);
  await getContextHook()({ sessionID: "ses_gh", agent: "build" });
  const event = {
    tool: "bash", sessionID: "ses_gh", callID: "call_2",
    input: { command: "gh pr create --fill" },
  };
  await getToolHook()(event);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:9999/tool-use");
  assert.equal(calls[0].opts.headers.authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    sessionKey: "opencode:build:ses_gh",
    tool: "gh",
    command: "gh pr create --fill",
    callRef: "call_2",
  });
  assert.equal(event.input.command, "gh pr create --fill", "bash input stays untouched");
  dispose?.();
}

async function wakeWithHold(runner, frame) {
  // wake()'s child is unref'd so a bare caller is not held open by an
  // agent run; without a live handle here the loop can drain before the
  // child's exit event dispatches and the await never settles.
  const hold = setInterval(() => {}, 25);
  try {
    return await runner.wake(frame);
  } finally {
    clearInterval(hold);
  }
}

async function waitForTrace(trace, text) {
  const traceText = () => (existsSync(trace) ? readFileSync(trace, "utf8") : "");
  const deadline = Date.now() + 10_000;
  while (!traceText().includes(text)) {
    if (Date.now() > deadline) throw new Error("timeout waiting for the child");
    await sleep(20);
  }
  return traceText();
}

function gateBinBody() {
  return [
    'import { appendFileSync, existsSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    'const message = args[3] ?? "x";',
    "appendFileSync(process.env.TRACE, `${message}\\n`);",
    "const tick = () => {",
    "  if (existsSync(process.env.RELEASE)) process.exit(0);",
    "  setTimeout(tick, 20);",
    "};",
    "tick();",
  ].join("\n");
}

async function settleServer(calls) {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.statusCode = 202;
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

function fakeBin(dir, body) {
  const file = path.join(dir, "fake-opencode.mjs");
  writeFileSync(file, `#!${process.execPath}\n${body}`);
  chmodSync(file, 0o755);
  return file;
}

// Windows cannot exec a shebang script directly; every test that spawns a
// fake bin itself launches node with the script, mirroring spawnWake.
function spawnFakeBin(dir, body, args, options = {}) {
  const file = fakeBin(dir, body);
  return spawn(process.execPath, [file, ...args], options);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function deadPid() {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  const pid = child.pid;
  await once(child, "exit");
  return pid;
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

test("a wake child is denied its own dispatch listener and forgets its record", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const out = path.join(dir, "env.txt");
  const stateDir = path.join(dir, "state");
  try {
    await withEnv(
      {
        OPENCODE_BIN: fakeBin(dir, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.OUT, String(process.env.WINCH_DISPATCH_ENABLED));\n`),
        OUT: out,
        WINCH_DISPATCH_ENABLED: "1",
      },
      async () => {
        const runner = createWakeRunner({ logger: null, stateDir });
        // wake()'s child is unref'd so a bare caller is not held open by an
        // agent run; without a live handle here the loop can drain before the
        // child's exit event dispatches and the await never settles.
        const hold = setInterval(() => {}, 25);
        try {
          await runner.wake({ agent: "build", message: "ITM-env" });
        } finally {
          clearInterval(hold);
        }
        assert.equal(readFileSync(out, "utf8"), "0");
        assert.deepEqual(readdirSync(stateDir), [], "record removed when the child exits");
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wake runs the child in the workspace it was given", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const ws = mkdtempSync(path.join(tmpdir(), "winch-ws-"));
  const out = path.join(dir, "cwd.txt");
  const bin = fakeBin(dir, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.OUT, process.cwd());\n`);
  try {
    await withEnv({ OPENCODE_BIN: bin, OUT: out, WINCH_DISPATCH_ENABLED: "0" }, async () => {
      const runner = createWakeRunner({ logger: null, stateDir: path.join(dir, "state") });
      const hold = setInterval(() => {}, 25);
      try {
        await runner.wake({ agent: "build", message: "ITM-ws", cwd: ws });
      } finally {
        clearInterval(hold);
      }
      assert.equal(realpathSync(readFileSync(out, "utf8")), realpathSync(ws));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});

test("reaps only wake children whose spawning owner is gone", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const stateDir = path.join(dir, "state");
  const alive = spawnFakeBin(dir, `setInterval(() => {}, 1000);\n`, ["run", "--agent", "build", "ITM-alive"], { detached: true, stdio: "ignore" });
  const orphan = spawnFakeBin(dir, `setInterval(() => {}, 1000);\n`, ["run", "--agent", "build", "ITM-orphan"], { detached: true, stdio: "ignore" });
  try {
    await sleep(120); // let both exec so their command line is readable
    const owner = await deadPid();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, `wake-${process.pid}-${alive.pid}.json`),
      JSON.stringify({ pid: alive.pid, ownerPid: process.pid, agent: "build", message: "ITM-alive" }),
    );
    writeFileSync(
      path.join(stateDir, `wake-${owner}-${orphan.pid}.json`),
      JSON.stringify({ pid: orphan.pid, ownerPid: owner, agent: "build", message: "ITM-orphan" }),
    );

    const runner = createWakeRunner({ logger: null, stateDir });
    assert.equal(runner.reapOrphans(), 1);
    await once(orphan, "exit");
    assert.equal(alive.exitCode, null, "a child of a live owner must keep running");
    assert.equal(alive.signalCode, null);
  } finally {
    alive.kill("SIGKILL");
    orphan.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drops records whose child already exited", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const stateDir = path.join(dir, "state");
  try {
    const child = await deadPid();
    const owner = await deadPid();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, `wake-${owner}-${child}.json`),
      JSON.stringify({ pid: child, ownerPid: owner, agent: "build", message: "ITM-gone" }),
    );
    const runner = createWakeRunner({ logger: null, stateDir });
    assert.equal(runner.reapOrphans(), 0);
    assert.deepEqual(readdirSync(stateDir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key already running rejects a second wake without spawning", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const stateDir = path.join(dir, "state");
  const trace = path.join(dir, "trace.txt");
  const release = path.join(dir, "release.txt");
  const bin = fakeBin(dir, gateBinBody());
  try {
    await withEnv(
      { OPENCODE_BIN: bin, TRACE: trace, RELEASE: release, WINCH_DISPATCH_ENABLED: "0" },
      async () => {
        const runner = createWakeRunner({ logger: null, stateDir });
        const hold = setInterval(() => {}, 25);
        try {
          const first = runner.wake({ agent: "build", message: "ITM-one", key: "ADM-1", admissionId: "ADM-1" });
          const dup = await runner.wake({ agent: "build", message: "ITM-one", key: "ADM-1", admissionId: "ADM-1" });
          assert.deepEqual(dup, { deduped: true }, "the same key resolves deduplicated while its child lives");
          assert.equal(await waitForTrace(trace, "ITM-one"), "ITM-one\n", "exactly one child for the key");
          writeFileSync(release, "1");
          await first;
        } finally {
          clearInterval(hold);
        }
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a child exit settles the admission on the core", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const stateDir = path.join(dir, "state");
  const calls = [];
  const server = await settleServer(calls);
  const bin = fakeBin(dir, "process.exit(0);\n");
  try {
    await withEnv({ OPENCODE_BIN: bin, WINCH_DISPATCH_ENABLED: "0" }, async () => {
      const runner = createWakeRunner({ logger: null, stateDir, dispatchUrl: `http://127.0.0.1:${server.address().port}`, bearer: "tok", consumerId: "opencode:tui" });
      await wakeWithHold(runner, { agent: "build", message: "ITM-settle", key: "ADM-9", admissionId: "ADM-9" });
      const deadline = Date.now() + 5000;
      while (calls.length === 0 && Date.now() < deadline) await sleep(20);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/dispatch/notify");
      assert.equal(calls[0].auth, "Bearer tok");
      assert.equal(calls[0].body.type, "settle");
      assert.equal(calls[0].body.admissionId, "ADM-9");
      assert.equal(calls[0].body.consumerId, "opencode:tui");
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
