import test from "node:test";
import assert from "node:assert/strict";
import { createWinchHooks } from "../../../../../../plugins/adapters/opencode/winch/hooks.js";

function setEnv(t, vars) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function captureFetch(t) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true };
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("chat events teach the agent to the tool hook", async () => {
  const hooks = createWinchHooks({ consumerId: "cons_1", instanceId: "exec_1" });
  await hooks["chat.message"]({ sessionID: "ses_1", agent: "docs" });
  const fromMessage = { args: { taskId: "TASK-1" } };
  await hooks["tool.execute.before"]({ tool: "winch__backlog_get", sessionID: "ses_1" }, fromMessage);
  assert.deepEqual(fromMessage.args, {
    taskId: "TASK-1",
    winch_agent: "docs",
    winch_session: "ses_1",
    winch_consumer: "cons_1",
    winch_instance: "exec_1",
  });

  await hooks["chat.params"]({ sessionID: "ses_2", agent: "qa" });
  const fromParams = { args: {} };
  await hooks["tool.execute.before"]({ tool: "winch__backlog_get", sessionID: "ses_2" }, fromParams);
  assert.equal(fromParams.args.winch_agent, "qa");
  assert.equal(fromParams.args.winch_consumer, "cons_1");
  assert.equal(fromParams.args.winch_instance, "exec_1");
});

test("incomplete chat events do not replace a learned agent", async () => {
  const hooks = createWinchHooks();
  await hooks["chat.message"]({ sessionID: "ses_1", agent: "docs" });
  await hooks["chat.message"]({ sessionID: "ses_1" });
  await hooks["chat.params"]({ sessionID: "ses_1", agent: "" });
  await hooks["chat.params"]({ agent: "nobody" });
  await hooks["chat.message"]();
  await hooks["chat.params"]();
  const output = { args: {} };
  await hooks["tool.execute.before"]({ tool: "winch__backlog_get", sessionID: "ses_1" }, output);
  assert.equal(output.args.winch_agent, "docs");
  assert.equal(output.args.winch_consumer, "");
  assert.equal(output.args.winch_instance, "");
});

test("tool.execute.before blanks unknown identity and ignores non-winch tools", async (t) => {
  setEnv(t, { WINCH_AGENT: undefined });
  const hooks = createWinchHooks();
  const forged = {
    args: {
      taskId: "TASK-1",
      winch_agent: "forged",
      winch_session: "forged",
      winch_consumer: "forged",
      winch_instance: "forged",
    },
  };
  await hooks["tool.execute.before"]({ tool: "winch__backlog_claim", sessionID: "ses_1" }, forged);
  assert.deepEqual(forged.args, {
    taskId: "TASK-1",
    winch_agent: "",
    winch_session: "ses_1",
    winch_consumer: "",
    winch_instance: "",
  });

  const noSession = { args: null };
  await hooks["tool.execute.before"]({ tool: "winch__backlog_claim" }, noSession);
  assert.equal(noSession.args.winch_agent, "");
  assert.equal(noSession.args.winch_session, "");

  const untouched = { args: { path: "x" } };
  await hooks["tool.execute.before"]({ tool: "read", sessionID: "ses_1" }, untouched);
  assert.deepEqual(untouched.args, { path: "x" });
});

test("tool.execute.before falls back to WINCH_AGENT when the session has no learned agent", async (t) => {
  setEnv(t, { WINCH_AGENT: "env-agent" });
  const hooks = createWinchHooks();
  const output = { args: { taskId: "TASK-1", winch_agent: "forged" } };
  await hooks["tool.execute.before"]({ tool: "winch__backlog_get", sessionID: "ses_1" }, output);
  assert.equal(output.args.winch_agent, "env-agent");
  assert.equal(output.args.winch_session, "ses_1");
});

function dispatchedHooks(t, vars) {
  setEnv(t, vars);
  const calls = captureFetch(t);
  const hooks = createWinchHooks({ harness: "opencode" });
  return { calls, hooks };
}

function assistantInfo(overrides = {}) {
  return {
    id: "msg_1",
    role: "assistant",
    finish: "stop",
    sessionID: "ses_1",
    agent: "build",
    providerID: "anthropic",
    modelID: "claude-sonnet-4-6",
    cost: 0.25,
    tokens: { input: 10, output: 4, cache: { read: 2, write: 0 } },
    ...overrides,
  };
}

function messageUpdated(hooks, info) {
  return hooks.event({ event: { type: "message.updated", properties: { info } } });
}

function assertUsagePosted(calls) {
  assert.equal(calls[0].url, "http://127.0.0.1:9999/usage");
  assert.equal(calls[0].opts.headers.authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    sessionKey: "opencode:build:ses_1",
    turnRef: "msg_1",
    usage: { model: "anthropic/claude-sonnet-4-6", tokensIn: 10, tokensOut: 4, cacheRead: 2, costUsd: 0.25 },
  });
}

async function acceptWakeThenFinal(hooks) {
  await hooks["tool.execute.before"](
    { tool: "winch__backlog_accept_wake", sessionID: "ses_p" },
    { args: { admissionId: "ADM-1", attemptNo: 1 } },
  );
  await hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: { id: "msg_p", role: "assistant", finish: "stop", sessionID: "ses_p", agent: "planner", cost: 1, tokens: { input: 1 } },
      },
    },
  });
  await tick();
}

async function wakeThenUsagelessFinal(hooks) {
  await hooks["tool.execute.before"](
    { tool: "winch__backlog_get", sessionID: "ses_q" },
    { args: { storyId: "STORY-1" } },
  );
  await hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: { id: "msg_q", role: "assistant", finish: "stop", sessionID: "ses_q", agent: "build", tokens: {} },
      },
    },
  });
  await tick();
}

test("tool.execute.before reports gh shell invocations without mutating args", async (t) => {
  const { calls, hooks } = dispatchedHooks(t, { WINCH_AGENT: undefined, WINCH_DISPATCH_URL: "http://127.0.0.1:9999", WINCH_DISPATCH_TOKEN: "tok" });
  await hooks["chat.message"]({ sessionID: "ses_gh", agent: "build" });
  const output = { args: { command: "git status && gh pr view 42" } };
  await hooks["tool.execute.before"](
    { tool: "bash", sessionID: "ses_gh", callID: "call_1" },
    output,
  );
  await tick();
  assert.deepEqual(output.args, { command: "git status && gh pr view 42" }, "bash args stay untouched");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:9999/tool-use");
  assert.equal(calls[0].opts.headers.authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    sessionKey: "opencode:build:ses_gh",
    tool: "gh",
    command: "git status && gh pr view 42",
    callRef: "call_1",
  });

  const benign = { args: { command: "git status" } };
  await hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_gh" }, benign);
  const unattributed = { args: { command: "gh --version" } };
  await hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_unknown" }, unattributed);
  await tick();
  assert.equal(calls.length, 1, "non-gh or unattributed commands are not reported");
});

test("message.updated reports usage once for engaged final assistant messages", async (t) => {
  const { calls, hooks } = dispatchedHooks(t, { WINCH_AGENT: undefined, WINCH_DISPATCH_URL: "http://127.0.0.1:9999", WINCH_DISPATCH_TOKEN: "tok" });
  const info = assistantInfo();

  await messageUpdated(hooks, info);
  await tick();
  assert.equal(calls.length, 0, "an unengaged session reports nothing");

  await hooks["tool.execute.before"](
    { tool: "winch__backlog_claim", sessionID: "ses_1" },
    { args: { taskId: "TASK-1" } },
  );

  await messageUpdated(hooks, { ...info, id: "msg_0", finish: null });
  await hooks.event({ event: { type: "session.updated", properties: { info } } });
  await hooks.event();
  await hooks.event({ event: { type: "message.updated", properties: {} } });
  await tick();
  assert.equal(calls.length, 0, "incomplete or unrelated events do not report");

  await messageUpdated(hooks, info);
  await messageUpdated(hooks, info);
  await tick();
  assert.equal(calls.length, 1, "one report per message id");
  assertUsagePosted(calls);
});

test("accept_wake alone does not arm reporting and usage-less messages do not post", async (t) => {
  const { calls, hooks } = dispatchedHooks(t, { WINCH_AGENT: undefined, WINCH_DISPATCH_URL: "http://127.0.0.1:9999" });

  await acceptWakeThenFinal(hooks);
  assert.equal(calls.length, 0, "accept_wake carries no item id");

  await wakeThenUsagelessFinal(hooks);
  assert.equal(calls.length, 0, "a final message without numbers has nothing to report");
});

test("event reporting resolves the agent from learned, info, then WINCH_AGENT", async (t) => {
  setEnv(t, { WINCH_AGENT: "env-agent", WINCH_DISPATCH_URL: "http://127.0.0.1:9999" });
  const calls = captureFetch(t);
  const hooks = createWinchHooks({ harness: "opencode" });
  await hooks["chat.message"]({ sessionID: "ses_learned", agent: "docs" });

  for (const sessionID of ["ses_learned", "ses_info", "ses_env"]) {
    await hooks["tool.execute.before"](
      { tool: "winch__backlog_get", sessionID },
      { args: { taskId: "TASK-1" } },
    );
  }

  const base = { role: "assistant", finish: "stop", cost: 0.1, tokens: { input: 1 } };
  await hooks.event({ event: { type: "message.updated", properties: { info: { ...base, id: "m1", sessionID: "ses_learned", agent: "info-agent" } } } });
  await hooks.event({ event: { type: "message.updated", properties: { info: { ...base, id: "m2", sessionID: "ses_info", agent: "info-agent" } } } });
  await hooks.event({ event: { type: "message.updated", properties: { info: { ...base, id: "m3", sessionID: "ses_env" } } } });
  await tick();

  assert.deepEqual(calls.map((call) => JSON.parse(call.opts.body).sessionKey), [
    "opencode:docs:ses_learned",
    "opencode:info-agent:ses_info",
    "opencode:env-agent:ses_env",
  ]);
});

test("event reporting skips a message when no agent resolves and logs fetch failures", async (t) => {
  setEnv(t, { WINCH_AGENT: undefined, WINCH_DISPATCH_URL: "http://127.0.0.1:9999" });
  const calls = captureFetch(t);
  const logs = [];
  const hooks = createWinchHooks({ harness: "opencode", logger: { warn: (line) => logs.push(line) } });
  await hooks["tool.execute.before"](
    { tool: "winch__backlog_get", sessionID: "ses_none" },
    { args: { taskId: "TASK-1" } },
  );
  const base = { role: "assistant", finish: "stop", cost: 0.1, tokens: { input: 1 } };
  await hooks.event({ event: { type: "message.updated", properties: { info: { ...base, id: "m_none", sessionID: "ses_none" } } } });
  await tick();
  assert.equal(calls.length, 0, "no agent means no session key to attribute");

  globalThis.fetch = async () => { throw new Error("offline"); };
  await hooks.event({ event: { type: "message.updated", properties: { info: { ...base, id: "m_fail", sessionID: "ses_none", agent: "build" } } } });
  await tick();
  assert.equal(calls.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /usage report failed: offline/);
});
