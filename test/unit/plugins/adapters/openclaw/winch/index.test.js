import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { hostname } from "node:os";
import { Readable } from "node:stream";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "openclaw/plugin-sdk/plugin-entry") {
      return { url: "mock:openclaw-plugin-entry", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:openclaw-plugin-entry") {
      return {
        format: "module",
        source: "export function definePluginEntry(entry) { return entry; }",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { default: plugin } = await import("../../../../../../plugins/adapters/openclaw/winch/index.js");

const WINCH_ENV = [
  "WINCH_HARNESS",
  "WINCH_CONSUMER_ID",
  "WINCH_EXECUTOR_ID",
  "WINCH_WEBHOOK_BEARER",
  "WINCH_DISPATCH_URL",
  "WINCH_DISPATCH_TOKEN",
];

function setEnv(t, vars = {}) {
  const saved = {};
  for (const key of new Set([...WINCH_ENV, ...Object.keys(vars)])) {
    const value = Object.hasOwn(vars, key) ? vars[key] : undefined;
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

function makeApi({
  pluginConfig = {},
  hasOn = true,
  hasRoute = true,
  hasService = true,
} = {}) {
  const handlers = new Map();
  const logs = { info: [], warn: [] };
  let route = null;
  let service = null;
  const api = {
    pluginConfig,
    logger: {
      info: (line) => logs.info.push(line),
      warn: (line) => logs.warn.push(line),
    },
  };
  if (hasOn) api.on = (name, callback) => { handlers.set(name, callback); };
  if (hasRoute) api.registerHttpRoute = (entry) => { route = entry; };
  if (hasService) api.registerService = (entry) => { service = entry; };
  return { api, handlers, logs, getRoute: () => route, getService: () => service };
}

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(key, value) { this.headers[key] = value; },
    end(body) { this.body = body ?? ""; },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the package exposes the winch plugin entry and config schema", () => {
  assert.equal(plugin.id, "winch");
  assert.equal(plugin.name, "Winch");
  assert.equal(typeof plugin.register, "function");
  const schema = plugin.configSchema();
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, true);
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    "dispatchEnabled",
    "dispatchOpenclawBin",
    "dispatchPublicBaseUrl",
    "dispatchReconcileMs",
    "winchConsumerId",
    "winchExecutorId",
    "winchHarness",
  ]);
  assert.equal(schema.properties.dispatchEnabled.type, "boolean");
  assert.equal(schema.properties.dispatchReconcileMs.type, "integer");
});

test("register stamps before_tool_call with the configured identity", (t) => {
  setEnv(t);
  const { api, handlers } = makeApi({
    pluginConfig: { winchHarness: "custom", winchConsumerId: "cons_1", winchExecutorId: "exec_1" },
  });
  plugin.register(api);
  const before = handlers.get("before_tool_call");
  assert.equal(typeof before, "function");

  const stamped = before(
    { toolName: "mcp__winch__backlog_claim", params: { taskId: "TASK-1" } },
    { agentId: "scout", sessionKey: "ses_1" },
  );
  assert.deepEqual(stamped.params._meta.winch, {
    harness: "custom",
    agent: "scout",
    session: "ses_1",
    consumer: "cons_1",
    instance: "exec_1",
  });
  assert.equal(stamped.params.taskId, "TASK-1");
  assert.equal(before({ toolName: "bash", params: {} }, { agentId: "scout", sessionKey: "ses_1" }), undefined);
  assert.equal(before({ toolName: "mcp__winch__backlog_claim", params: {} }, {}), undefined);
});

function registerPlugin(t, pluginConfig = {}, envVars = {}) {
  setEnv(t, envVars);
  const calls = captureFetch(t);
  const { api, handlers, logs, getRoute, getService } = makeApi({ pluginConfig });
  plugin.register(api);
  return { handlers, logs, getRoute, getService, calls };
}

function callBefore(before, toolName, params, context = { agentId: "scout", sessionKey: "ses_1" }) {
  return before({ toolName, params }, context);
}

function stampFor(handlers) {
  return handlers.get("before_tool_call")(
    { toolName: "mcp__winch__backlog_get", params: { id: "TASK-1" } },
    { agentId: "scout", sessionKey: "ses_1" },
  );
}

function seedRunUsage(llmOutput) {
  llmOutput({ runId: "r1", resolvedRef: "acme/model", usage: { input: 10, output: 2, cacheRead: 1 } }, { sessionKey: "ses_engaged", agentId: "scout" });
  llmOutput({ runId: "r1", resolvedRef: "acme/model", usage: { input: 5, output: 3 } }, { sessionKey: "ses_engaged", agentId: "scout" });
  llmOutput({ runId: "r2", usage: { input: 9 } }, { sessionKey: "ses_other", agentId: "scout" });
  llmOutput({ runId: "r3", usage: { input: 1 } }, { sessionKey: "ses_bad" });
  llmOutput({ runId: "r4", resolvedRef: "acme/model", usage: { input: 4 } }, { sessionKey: "ses_engaged", agentId: "scout" });
  llmOutput({ runId: "r5" }, { sessionKey: "ses_engaged", agentId: "scout" });
}

function agentEndNegatives(agentEnd) {
  agentEnd({ runId: "r2" }, { sessionKey: "ses_other" });
  agentEnd({ runId: "r1" }, {});
  agentEnd({ runId: "r5" }, { sessionKey: "ses_engaged" });
  agentEnd({ runId: "r3" }, { sessionKey: "ses_bad" });
}

function engageSession(handlers, taskId, sessionKey) {
  handlers.get("before_tool_call")(
    { toolName: "mcp__winch__backlog_get", params: { id: taskId } },
    { agentId: "scout", sessionKey },
  );
}

function unengagedReplies(reply) {
  reply({ usageState: { sessionId: "ses_unengaged", agentId: "scout", usage: { input: 7 } } });
  reply({});
}

async function dispatchServer(t, calls) {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      calls.push({ url: req.url, body: raw ? JSON.parse(raw) : null });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/dispatch/register" ? { ok: true } : { resume: [], start: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("before_tool_call reports gh shell invocations with identity and auth", async (t) => {
  const { handlers, calls } = registerPlugin(t, { winchHarness: "custom" }, { WINCH_DISPATCH_URL: "http://127.0.0.1:9999", WINCH_DISPATCH_TOKEN: "tok" });
  const before = handlers.get("before_tool_call");

  const result = before(
    { toolName: "bash", params: { command: "git status && gh pr view 42" }, toolCallId: "call_1" },
    { agentId: "scout", sessionKey: "ses_1" },
  );
  assert.equal(result, undefined, "non-winch tool stays unstamped");
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:9999/tool-use");
  assert.equal(calls[0].opts.headers.authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    sessionKey: "custom:scout:ses_1",
    tool: "gh",
    command: "git status && gh pr view 42",
    callRef: "call_1",
  });

  callBefore(before, "bash", { command: "git status" });
  callBefore(before, "bash", { command: "gh --version" }, {});
  const stamped = callBefore(before, "mcp__winch__backlog_get", { id: "TASK-1" });
  await tick();
  assert.equal(calls.length, 1, "benign, unattributed or winch calls are not reported");
  assert.equal(stamped.params._meta.winch.agent, "scout", "winch stamping still works");
});

test("register falls back to WINCH_* env and harness:hostname defaults", (t) => {
  setEnv(t, {
    WINCH_HARNESS: "harness-env",
    WINCH_CONSUMER_ID: "consumer-env",
    WINCH_EXECUTOR_ID: "executor-env",
  });
  const fromEnv = makeApi();
  plugin.register(fromEnv.api);
  assert.deepEqual(stampFor(fromEnv.handlers).params._meta.winch, {
    harness: "harness-env", agent: "scout", session: "ses_1",
    consumer: "consumer-env", instance: "executor-env",
  });

  setEnv(t);
  const defaults = makeApi();
  plugin.register(defaults.api);
  assert.deepEqual(stampFor(defaults.handlers).params._meta.winch, {
    harness: "openclaw", agent: "scout", session: "ses_1",
    consumer: `openclaw:${hostname()}`,
  });
});

test("agent_end flushes accumulated run usage only for engaged sessions", async (t) => {
  const { handlers, calls } = registerPlugin(t, { winchHarness: "custom" }, { WINCH_DISPATCH_URL: "http://127.0.0.1:9999", WINCH_DISPATCH_TOKEN: "tok" });
  const before = handlers.get("before_tool_call");
  const llmOutput = handlers.get("llm_output");
  const agentEnd = handlers.get("agent_end");

  seedRunUsage(llmOutput);

  callBefore(before, "mcp__winch__backlog_claim", { taskId: "TASK-1" }, { agentId: "scout", sessionKey: "ses_engaged" });

  agentEnd({ runId: "r1" }, { sessionKey: "ses_engaged" });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:9999/usage");
  assert.equal(calls[0].opts.headers.authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    sessionKey: "custom:scout:ses_engaged", turnRef: "r1",
    usage: { model: "acme/model", tokensIn: 15, tokensOut: 5, cacheRead: 1 },
  });

  agentEndNegatives(agentEnd);
  await tick();
  assert.equal(calls.length, 1, "unengaged and empty runs do not report");

  agentEnd({ sessionKey: "ses_engaged", runId: "r4" }, {});
  await tick();
  assert.equal(calls.length, 2, "agent_end falls back to event.sessionKey and event.runId");
  assert.equal(JSON.parse(calls[1].opts.body).turnRef, "r4");
});

test("reply_payload_sending reports usageState and falls back to usageState.sessionId", async (t) => {
  const { handlers, calls } = registerPlugin(t);
  const reply = handlers.get("reply_payload_sending");

  engageSession(handlers, "TASK-1", "agent:main:ses_1");
  const returned = reply({ runId: "r1", sessionKey: "agent:main:ses_1", usageState: { resolvedRef: "acme/model", agentId: "scout", usage: { input: 4, output: 2 } } });
  assert.equal(returned, undefined);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:38293/usage");
  assert.equal(calls[0].opts.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    sessionKey: "openclaw:scout:agent:main:ses_1", turnRef: "r1",
    usage: { model: "acme/model", tokensIn: 4, tokensOut: 2, cacheRead: null, costUsd: null },
  });

  engageSession(handlers, "TASK-2", "ses_sid");
  reply({ usageState: { sessionId: "ses_sid", agentId: "scout", usage: { input: 1 } } });
  await tick();
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].opts.body), {
    sessionKey: "openclaw:scout:ses_sid",
    turnRef: null,
    usage: { model: null, tokensIn: 1, tokensOut: null, cacheRead: null, costUsd: null },
  });

  unengagedReplies(reply);
  await tick();
  assert.equal(calls.length, 2, "no engaged session or no snapshot reports nothing");
});

test("register warns when the host cannot register hooks", (t) => {
  setEnv(t);
  const { api, logs } = makeApi({ hasOn: false });
  plugin.register(api);
  assert.ok(logs.warn.some((line) => /api\.on unavailable/.test(line)));
  assert.ok(logs.info.some((line) => /winch: registered/.test(line)));
});

test("register installs the wake route and checks bearer auth", async (t) => {
  setEnv(t, { WINCH_WEBHOOK_BEARER: "secret" });
  const { api, getRoute } = makeApi();
  plugin.register(api);
  const route = getRoute();
  assert.ok(route);
  assert.equal(route.path, "/api/winch/dispatch");
  assert.equal(route.auth, "plugin");
  assert.equal(route.match, "exact");

  const ping = Readable.from([JSON.stringify({ type: "ping" })]);
  ping.method = "POST";
  ping.headers = { authorization: "Bearer secret" };
  const pingRes = fakeResponse();
  await route.handler(ping, pingRes);
  assert.equal(pingRes.statusCode, 200);
  assert.deepEqual(JSON.parse(pingRes.body), { ok: true, test: true });

  const bad = { method: "POST", headers: { authorization: "Bearer wrong" } };
  const badRes = fakeResponse();
  await route.handler(bad, badRes);
  assert.equal(badRes.statusCode, 401);
  assert.match(badRes.body, /unauthorized/);

  const get = { method: "GET", headers: { authorization: "Bearer secret" } };
  const getRes = fakeResponse();
  await route.handler(get, getRes);
  assert.equal(getRes.statusCode, 405);
  assert.equal(getRes.headers.allow, "POST");
});

test("register skips the route without a bearer and skips dispatch when disabled", (t) => {
  setEnv(t);
  const missingBearer = makeApi();
  plugin.register(missingBearer.api);
  assert.equal(missingBearer.getRoute(), null);
  assert.ok(missingBearer.logs.warn.some((line) => /dispatch needs WINCH_WEBHOOK_BEARER/.test(line)));

  setEnv(t, { WINCH_WEBHOOK_BEARER: "secret" });
  const disabled = makeApi({ pluginConfig: { dispatchEnabled: false } });
  plugin.register(disabled.api);
  assert.equal(disabled.getRoute(), null);
  const service = disabled.getService();
  assert.equal(service.id, "winch-dispatch");
  return service.start().then(() => {
    assert.ok(disabled.logs.info.some((line) => /dispatch disabled by config/.test(line)));
    return service.stop();
  });
});

test("dispatch service start warns and stays off without executor env", async (t) => {
  setEnv(t, { WINCH_WEBHOOK_BEARER: "secret" });
  const { api, logs, getService } = makeApi();
  plugin.register(api);
  const service = getService();
  await service.start();
  assert.ok(logs.warn.some((line) => /dispatch needs WINCH_EXECUTOR_ID and WINCH_WEBHOOK_BEARER/.test(line)));
  await service.stop();
});

test("dispatch service start registers and recovers against the dispatch server", async (t) => {
  const calls = [];
  const dispatchUrl = await dispatchServer(t, calls);
  setEnv(t, {
    WINCH_WEBHOOK_BEARER: "secret",
    WINCH_EXECUTOR_ID: "exec_1",
    WINCH_CONSUMER_ID: "cons_1",
    WINCH_DISPATCH_URL: dispatchUrl,
  });
  const { api, getService } = makeApi({ pluginConfig: { dispatchReconcileMs: 0, dispatchPublicBaseUrl: "http://127.0.0.1:18789" } });
  plugin.register(api);
  const service = getService();
  await service.start();
  const deadline = Date.now() + 2000;
  while (calls.length < 2 && Date.now() < deadline) await sleep(10);
  assert.equal(calls[0].url, "/dispatch/register");
  assert.equal(calls[0].body.harness, "openclaw");
  assert.equal(calls[0].body.consumerId, "cons_1");
  assert.equal(calls[0].body.executorId, "exec_1");
  assert.equal(calls[0].body.url, "http://127.0.0.1:18789/api/winch/dispatch");
  assert.equal(calls[0].body.bearer, "secret");
  assert.equal(calls[1].url, "/dispatch/recover");
  await service.stop();
});
