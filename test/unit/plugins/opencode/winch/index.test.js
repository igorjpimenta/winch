// index.test.js — the opencode adapter stamps a whole identity pair on winch
// calls, from the session's agent, and never trusts a model-supplied pair.
import test from "node:test";
import assert from "node:assert/strict";
import { createWinchHooks } from "../../../../../plugins/opencode/winch/hooks.js";
import { isWinchTool, stampWinchIdentity, stampWinchEvent } from "../../../../../plugins/opencode/winch/identity.js";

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
  const mod = await import("../../../../../plugins/opencode/winch/index.js");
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
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true }; };
  try {
    const mod = await import("../../../../../plugins/opencode/winch/index.js");
    // A stub host: the subscription yields one step event for a session
    // stamped by the tool hook, and none for an unstamped one. The agent is
    // learned the way setup learns it — from the context hook — and the
    // model ref comes from the session, which the adapter fetches once.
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
        subscribe: async function* ({ types, signal }) {
          assert.deepEqual(types, ["session.step.ended"]);
          yield { type: "session.step.ended", data: {
            sessionID: "ses_current", assistantMessageID: "msg_current", finish: "stop",
            tokens: { input: 10, output: 5, cache: { read: 3, write: 0 } }, cost: 0.2,
          } };
          yield { type: "session.step.ended", data: {
            sessionID: "ses_current", assistantMessageID: "msg_current", finish: "stop",
            tokens: { input: 10, output: 5, cache: { read: 3, write: 0 } }, cost: 0.2,
          } };
          yield { type: "session.step.ended", data: {
            sessionID: "ses_stranger", assistantMessageID: "msg_x", finish: "stop",
            tokens: { input: 9, output: 1, cache: { read: 0, write: 0 } }, cost: 0.1,
          } };
        },
      },
    };
    const dispose = await mod.default.setup(ctx);
    assert.equal(typeof dispose, "function", "setup returns the cleanup");
    await contextHook({ sessionID: "ses_current", agent: "build" });
    await stampInput({ tool: "winch__backlog_claim", sessionID: "ses_current", input: { taskId: "TASK-1" } }, { args: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.length, 1, "one report per message id");
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.sessionKey, "opencode:build:ses_current");
    assert.equal(body.usage.model, "acme/reasoner", "model resolved from the session");
    assert.equal(body.usage.cacheRead, 3);
    dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
