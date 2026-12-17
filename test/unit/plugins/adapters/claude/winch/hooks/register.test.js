// register.test.js — the Claude in-process mod: identity capture and whole-pair
// stamping, subagent inheritance, fail-closed guard, sidecar ensure, wake
// rebind and per-turn usage reporting.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "../../../../../../../plugins/adapters/claude/winch/hooks/register.js";

function harness({ envValues = {}, sessionId = "sess-new", options = {}, processResult = null } = {}) {
  const handlers = [];
  const on = (event, matcherOrHandler, maybeHandler) => {
    let matcher = null;
    let handler = matcherOrHandler;
    if (typeof matcherOrHandler === "object" && matcherOrHandler !== null) {
      matcher = matcherOrHandler;
      handler = maybeHandler;
    }
    const entry = { event, matcher, handler, catchHandler: null };
    handlers.push(entry);
    const registration = {
      catch(fn) { entry.catchHandler = fn; return registration; },
    };
    return registration;
  };
  register(on, options);
  const calls = { http: [], process: [] };
  const $ = {
    env: { get: async (name) => envValues[name] },
    session: { id: async () => sessionId },
    plugin: { root: "/plugin-root" },
    http: {
      fetch: async (url, init) => {
        calls.http.push({ url, init });
        return { ok: true, status: 200, text: "{}", headers: {} };
      },
    },
    process: {
      run: async (argv, init) => {
        calls.process.push({ argv, init });
        if (processResult) return processResult;
        return { exitCode: 0, stdout: JSON.stringify({ consumerId: "claude:host", executorId: "exec-1" }) };
      },
    },
  };
  const invoke = async (event, e) => {
    const list = handlers.filter((h) => h.event === event);
    const target = event === "tool.call"
      ? list.find((h) => h.matcher?.tool?.test?.(e.tool))
      : list[0];
    if (!target) throw new Error(`no handler for ${event}`);
    const nextCalls = [];
    const next = (value) => { nextCalls.push(value); return Promise.resolve({ result: "ok" }); };
    const result = await target.handler($, e, next);
    return { result, nextCalls, target, $, calls };
  };
  return { handlers, invoke, calls, $ };
}

test("session.start ensures the sidecar and stamps the default consumer id", async () => {
  const h = harness({
    sessionId: "sess-1",
    envValues: {
      WINCH_HARNESS: "claude",
      WINCH_EXECUTOR_ID: "exec-1",
      WINCH_DISPATCH_URL: "http://127.0.0.1:4000",
      WINCH_WEBHOOK_BEARER: "bearer-123",
    },
    processResult: {
      exitCode: 0,
      stdout: JSON.stringify({ consumerId: "claude:host", executorId: "exec-1", dispatchUrl: "http://127.0.0.1:4000" }),
    },
  });
  await h.invoke("classic.SessionStart", { session_id: "sess-1", agent_type: "atlas" });
  await h.invoke("session.start", { cwd: "/tmp", surface: null, isInteractive: true });
  assert.equal(h.calls.process.length, 1);
  assert.equal(h.calls.process[0].argv[0], "node");
  assert.match(h.calls.process[0].argv[1], /lib\/ensure-sidecar\.js$/);
  assert.equal(h.calls.process[0].init.env.WINCH_EXECUTOR_ID, "exec-1");
  assert.equal(h.calls.process[0].init.env.WINCH_WEBHOOK_BEARER, "bearer-123");

  const tool = await h.invoke("tool.call", { tool: "mcp__winch__backlog_get", task_id: "T-1", winch_agent: "spoof", winch_session: "spoof-sess" });
  assert.equal(tool.nextCalls[0].winch_agent, "atlas");
  assert.equal(tool.nextCalls[0].winch_session, "sess-1");
  assert.equal(tool.nextCalls[0].winch_consumer, "claude:host");
  assert.equal(tool.nextCalls[0].winch_instance, "exec-1");
});

test("classic.SessionStart captures agent_type and stalls option/env precedence", async () => {
  const h = harness({
    sessionId: "sess-2",
    options: { harness: "option-harness", consumer_id: "option-consumer", executor_id: "option-exec", dispatch_url: "http://options" },
    envValues: { WINCH_HARNESS: "env-harness", WINCH_CONSUMER_ID: "env-consumer", WINCH_EXECUTOR_ID: "env-exec", WINCH_DISPATCH_URL: "http://env" },
    processResult: { exitCode: 1, stdout: "" },
  });
  await h.invoke("classic.SessionStart", { session_id: "sess-2", agent_type: "reviewer" });
  await h.invoke("session.start", { cwd: "/tmp", surface: null, isInteractive: false });
  const tool = await h.invoke("tool.call", { tool: "mcp__plugin_winch_winch__backlog_claim", taskId: "T-2" });
  assert.equal(tool.nextCalls[0].winch_agent, "reviewer");
  assert.equal(tool.nextCalls[0].winch_session, "sess-2");
  // env overrides options; a failed ensure leaves the configured consumer.
  assert.equal(tool.nextCalls[0].winch_consumer, "env-consumer");
  assert.equal(tool.nextCalls[0].winch_instance, "env-exec");
  assert.equal(h.calls.process[0].init.env.WINCH_HARNESS, "env-harness");
});

test("subagents inherit the main agent and session, and both plugin tool prefixes stamp", async () => {
  const h = harness({ envValues: { WINCH_AGENT: "env-agent" }, sessionId: "sess-3" });
  await h.invoke("classic.SessionStart", { session_id: "sess-3", agent_type: "planner" });
  await h.invoke("session.start", { cwd: "/tmp", surface: null, isInteractive: true });
  for (const toolName of ["mcp__winch__backlog_get", "mcp__plugin_winch_winch__backlog_get"]) {
    const sub = await h.invoke("tool.call", {
      tool: toolName,
      tool_use_id: "tu-1",
      agentId: "subagent-7",
      agent_type: "general-purpose",
      task_id: "T-3",
      winch_agent: "model-spoof",
      winch_session: "model-session",
    });
    assert.equal(sub.nextCalls[0].winch_agent, "planner");
    assert.equal(sub.nextCalls[0].winch_session, "sess-3");
    assert.equal(sub.nextCalls[0].agent_type, "general-purpose", "unrelated event fields survive");
  }
});

test("an unknown pair blanks both slots; non-winch tools are not matched", async () => {
  const h = harness({ envValues: {}, sessionId: "" });
  await h.invoke("classic.SessionStart", { session_id: "", agent_type: "" });
  await h.invoke("session.start", { cwd: "/tmp", surface: null, isInteractive: true });
  const winchList = h.handlers.filter((x) => x.event === "tool.call");
  assert.equal(winchList.length, 1);
  const matcher = winchList[0].matcher.tool;
  assert.equal(matcher.test("mcp__winch__backlog_get"), true);
  assert.equal(matcher.test("mcp__plugin_winch_winch__backlog_get"), true);
  assert.equal(matcher.test("mcp__other__backlog_get"), false);
  const unknown = await h.invoke("tool.call", { tool: "mcp__winch__backlog_get", task_id: "T-4", winch_agent: "spoof", winch_session: "spoof" });
  assert.equal(unknown.nextCalls[0].winch_agent, "");
  assert.equal(unknown.nextCalls[0].winch_session, "");
});

test("tool.call .catch fails closed unless next was already called", async () => {
  const h = harness({ envValues: {}, sessionId: "sess-catch" });
  await h.invoke("session.start", { cwd: "/tmp", surface: null, isInteractive: true });
  const target = h.handlers.find((x) => x.event === "tool.call" && x.catchHandler);
  assert.ok(target?.catchHandler);
  const freshNext = async () => ({ result: "never" });
  freshNext.called = false;
  const denied = await target.catchHandler(h.$, { tool: "mcp__winch__backlog_get" }, freshNext);
  assert.match(denied.deny, /identity guard failed/i);
  let forwarded = null;
  const calledNext = async (v) => { forwarded = v; return { result: "downstream" }; };
  calledNext.called = true;
  const passed = await target.catchHandler(h.$, { tool: "mcp__winch__backlog_get" }, calledNext);
  assert.deepEqual(passed, { result: "downstream" });
  assert.deepEqual(forwarded, { tool: "mcp__winch__backlog_get" });
});

test("session.start rebinds a fresh wake alias before sidecar ensure", async () => {
  const h = harness({
    envValues: {
      WINCH_AGENT: "atlas",
      WINCH_CLAUDE_WAKE_SESSION_ID: "WS-1",
      WINCH_CLAUDE_WAKE_OLD_EXTERNAL_ID: "sess-old",
      WINCH_DISPATCH_TOKEN: "mgmt-token",
    },
    sessionId: "sess-new",
  });
  await h.invoke("session.start", { cwd: "/tmp", surface: null, isInteractive: false });
  const rebind = h.calls.http.find((c) => c.url.endsWith("/dispatch/rebind"));
  assert.ok(rebind, "rebind posted");
  assert.equal(rebind.init.method, "POST");
  assert.equal(rebind.init.headers.authorization, "Bearer mgmt-token");
  const body = JSON.parse(rebind.init.body);
  assert.deepEqual(body, {
    sessionId: "WS-1",
    harness: "claude",
    agentId: "atlas",
    externalSessionId: "sess-new",
    oldExternalSessionId: "sess-old",
  });
});

test("turn.complete reports engaged sessions once per turnRef and skips unengaged ones", async () => {
  const h = harness({
    envValues: { WINCH_HARNESS: "claude", WINCH_DISPATCH_TOKEN: "tok" },
    sessionId: "sess-u",
    processResult: { exitCode: 0, stdout: JSON.stringify({ consumerId: "claude:host" }) },
  });
  await h.invoke("classic.SessionStart", { session_id: "sess-u", agent_type: "atlas" });
  await h.invoke("session.start", { cwd: "/tmp", surface: null, isInteractive: true });

  const usage = { model: "claude-sonnet", input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5 };
  const turn = { turnId: "turn-1", usage };
  const early = await h.invoke("turn.complete", turn);
  assert.equal(early.nextCalls.length, 1, "unengaged session still passes through");
  assert.equal(h.calls.http.filter((c) => c.url.endsWith("/usage")).length, 0);

  await h.invoke("tool.call", { tool: "mcp__winch__backlog_claim", taskId: "T-9" });
  await h.invoke("turn.complete", turn);
  await h.invoke("turn.complete", turn);
  const usageCalls = () => h.calls.http.filter((c) => c.url.endsWith("/usage"));
  assert.equal(usageCalls().length, 1, "same turnRef deduped");
  assert.equal(usageCalls()[0].init.headers.authorization, "Bearer tok");
  const body = JSON.parse(usageCalls()[0].init.body);
  assert.deepEqual(body, {
    sessionKey: "claude:atlas:sess-u",
    turnRef: "turn-1",
    usage: { model: "claude-sonnet", tokensIn: 100, tokensOut: 20, cacheRead: 5, costUsd: null },
  });

  await h.invoke("turn.complete", { turnId: "turn-2", usage: { ...usage, input_tokens: 7 } });
  assert.equal(usageCalls().length, 2);
  assert.equal(JSON.parse(usageCalls()[1].init.body).turnRef, "turn-2");
});
