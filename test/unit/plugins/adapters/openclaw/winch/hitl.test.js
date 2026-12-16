// hitl.test.js — OpenClaw wake-child permission gate: configured tools open
// winch rows, wait bounded by the host cap, and fail closed on loss/timeout.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createOpenClawHitl,
  isWakeChild,
  matchesHitlTool,
  normalizeHitlTools,
  resolveOpenClawIdentity,
} from "../../../../../../plugins/adapters/openclaw/winch/hitl.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeServer(handlers = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path: pathname, body, headers: init.headers ?? {}, signal: init.signal ?? null });
    const handler = handlers[pathname];
    if (!handler) throw new Error(`unexpected request: ${pathname}`);
    const result = typeof handler === "function" ? await handler(body, init) : handler;
    const status = result?.__status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => result,
    };
  };
  return { calls, fetchImpl };
}

const WAKE_ENV = {
  WINCH_WAKE_ITEM_ID: "TASK-1",
  WINCH_DISPATCH_URL: "http://winch.test",
  WINCH_DISPATCH_TOKEN: "tok",
};

test("hitl tool matcher supports exact and wildcard names", () => {
  assert.equal(normalizeHitlTools([" exec ", "", "browser_*"]).join(","), "exec,browser_*");
  assert.equal(normalizeHitlTools("exec, browser_*").length, 2);
  assert.equal(matchesHitlTool(["exec"], "exec"), true);
  assert.equal(matchesHitlTool(["exec"], "read"), false);
  assert.equal(matchesHitlTool(["browser_*"], "browser_click"), true);
  assert.equal(matchesHitlTool(["browser_*"], "exec"), false);
  assert.equal(matchesHitlTool(["*"], "anything"), true);
  assert.equal(matchesHitlTool([], "exec"), false);
  assert.equal(matchesHitlTool(["exec"], ""), false);
});

test("identity resolution matches the OpenClaw meta stamp order", () => {
  assert.deepEqual(resolveOpenClawIdentity({}, { agentId: "worker", sessionKey: "sk", sessionId: "sid", runId: "r" }), {
    agent: "worker", session: "sk",
  });
  assert.deepEqual(resolveOpenClawIdentity({}, { agentId: "worker", sessionId: "sid", runId: "r" }), {
    agent: "worker", session: "sid",
  });
  assert.deepEqual(resolveOpenClawIdentity({}, { agentId: "worker", runId: "r" }), {
    agent: "worker", session: "r",
  });
  assert.deepEqual(resolveOpenClawIdentity({ sessionId: "es" }, {}), { agent: null, session: "es" });
});

test("gate is enabled only for wake children with configured tools and clamps the timeout", () => {
  assert.equal(isWakeChild({}), false);
  assert.equal(isWakeChild({ WINCH_WAKE_SESSION_ID: "WS-1" }), true);
  assert.equal(isWakeChild({ WINCH_WAKE_ITEM_ID: "TASK-1" }), true);
  assert.equal(createOpenClawHitl({ cfg: { hitlTools: ["exec"] }, env: {} }).enabled, false);
  assert.equal(createOpenClawHitl({ cfg: { hitlTools: [] }, env: WAKE_ENV }).enabled, false);
  assert.equal(createOpenClawHitl({ cfg: { hitlTools: ["exec"] }, env: { ...WAKE_ENV, WINCH_HITL_ENABLED: "0" } }).enabled, false);
  const enabled = createOpenClawHitl({ cfg: { hitlTools: ["exec"], hitlTimeoutMs: 50 }, env: WAKE_ENV });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.timeoutMs, 1000, "timeout floors at 1s");
  const longer = createOpenClawHitl({ cfg: { hitlTools: ["exec"], hitlTimeoutMs: 10_000_000 }, env: WAKE_ENV });
  assert.equal(longer.timeoutMs, 10_000_000, "waits can exceed the config policy 10 minute ceiling");
  const capped = createOpenClawHitl({ cfg: { hitlTools: ["exec"], hitlTimeoutMs: 3_000_000_000 }, env: WAKE_ENV });
  assert.equal(capped.timeoutMs, 2_147_000_000, "timeout caps at OpenClaw's timer ceiling");
  const defaulted = createOpenClawHitl({ cfg: { hitlTools: ["exec"] }, env: WAKE_ENV });
  assert.equal(defaulted.timeoutMs, 2_147_000_000);
});

test("winch tools, ask_user, and unmatched tools are never gated", async () => {
  const { calls, fetchImpl } = fakeServer({});
  const hitl = createOpenClawHitl({
    cfg: { hitlTools: ["*"] },
    env: WAKE_ENV,
    fetchImpl,
  });
  const ctx = { agentId: "worker", sessionKey: "agent:worker:winch:TASK-1" };
  assert.equal(await hitl.gateToolCall({ toolName: "mcp__winch__backlog_claim", params: {} }, ctx), undefined);
  assert.equal(await hitl.gateToolCall({ toolName: "ask_user", params: {} }, ctx), undefined);
  assert.equal(calls.length, 0);

  const narrow = createOpenClawHitl({ cfg: { hitlTools: ["exec"] }, env: WAKE_ENV, fetchImpl });
  assert.equal(await narrow.gateToolCall({ toolName: "read", params: {} }, ctx), undefined);
  assert.equal(calls.length, 0);
});

test("configured tool opens a permission row, waits, and allows on operator allow", async () => {
  const { calls, fetchImpl } = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H1", immediate: false }),
    "/hitl/wait": () => ({ ok: true, decision: { behavior: "allow", updatedInput: { command: "ls" } } }),
  });
  const hitl = createOpenClawHitl({
    cfg: { hitlTools: ["exec"] },
    harness: "openclaw",
    consumerId: "openclaw:host",
    env: WAKE_ENV,
    fetchImpl,
  });
  const result = await hitl.gateToolCall(
    { toolName: "exec", toolCallId: "call_1", params: { command: "ls" } },
    { agentId: "worker", sessionKey: "agent:worker:winch:TASK-1" },
  );
  assert.equal(result, undefined);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].path, "/hitl/open");
  assert.equal(calls[0].headers.authorization, "Bearer tok");
  assert.deepEqual(calls[0].body, {
    kind: "permission",
    harness: "openclaw",
    agentId: "worker",
    externalSessionId: "agent:worker:winch:TASK-1",
    consumerId: "openclaw:host",
    toolUseId: "call_1",
    toolName: "exec",
    input: { command: "ls" },
  });
  assert.deepEqual(calls[1].body, { id: "H1" });
});

test("deny and pre-claim refusal block the tool call with the reason", async () => {
  const denied = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H2", immediate: false }),
    "/hitl/wait": () => ({ ok: true, decision: { behavior: "deny", message: "not now", interrupt: false } }),
  });
  const hitl = createOpenClawHitl({ cfg: { hitlTools: ["exec"] }, env: WAKE_ENV, fetchImpl: denied.fetchImpl });
  const blocked = await hitl.gateToolCall(
    { toolName: "exec", toolCallId: "call_2", params: { command: "rm -rf x" } },
    { agentId: "worker", sessionKey: "agent:worker:winch:TASK-1" },
  );
  assert.deepEqual(blocked, { block: true, blockReason: "not now" });

  const pre = fakeServer({
    "/hitl/open": () => ({
      ok: true, id: null, immediate: true,
      decision: { behavior: "deny", message: "claim or accept the wake before requesting tools", interrupt: false },
    }),
  });
  const preHitl = createOpenClawHitl({ cfg: { hitlTools: ["exec"] }, env: WAKE_ENV, fetchImpl: pre.fetchImpl });
  const refused = await preHitl.gateToolCall(
    { toolName: "exec", toolCallId: "call_3", params: {} },
    { agentId: "worker", sessionKey: "unclaimed" },
  );
  assert.deepEqual(refused, {
    block: true,
    blockReason: "claim or accept the wake before requesting tools",
  });
  assert.equal(pre.calls.length, 1, "pre-claim refusal returns immediately without waiting");
});

test("bridge failure fails closed", async () => {
  const warnings = [];
  const hitl = createOpenClawHitl({
    cfg: { hitlTools: ["exec"] },
    env: WAKE_ENV,
    fetchImpl: async () => { throw new Error("connection refused"); },
    logger: { warn: (line) => warnings.push(line) },
  });
  const result = await hitl.gateToolCall(
    { toolName: "exec", toolCallId: "call_x", params: {} },
    { agentId: "worker", sessionKey: "s" },
  );
  assert.equal(result.block, true);
  assert.match(result.blockReason, /permission request failed: connection refused/);
  assert.equal(warnings.length, 1);
});

test("host hook timeout blocks and cancels the pending winch row", async () => {
  const { calls, fetchImpl } = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H-timeout", immediate: false }),
    "/hitl/wait": (body, init) => new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (init.signal?.aborted) onAbort();
      else init.signal?.addEventListener("abort", onAbort, { once: true });
    }),
    "/hitl/cancel": () => ({ ok: true, cancelled: true, status: "cancelled" }),
  });
  const hitl = createOpenClawHitl({
    cfg: { hitlTools: ["exec"], hitlTimeoutMs: 1000 },
    env: WAKE_ENV,
    fetchImpl,
  });
  const started = Date.now();
  const result = await hitl.gateToolCall(
    { toolName: "exec", toolCallId: "call_t", params: {} },
    { agentId: "worker", sessionKey: "s" },
  );
  assert.equal(result.block, true);
  assert.match(result.blockReason, /timed out waiting for operator decision/);
  assert.ok(Date.now() - started >= 400, "waited near the configured host budget");
  const cancel = calls.find((c) => c.path === "/hitl/cancel");
  assert.ok(cancel, "pending row was cancelled");
  assert.equal(cancel.body.id, "H-timeout");
  assert.match(cancel.body.note, /timed out/);
});

test("aborted host tool call blocks, cancels its row, and stops waiting", async () => {
  const { calls, fetchImpl } = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H-abort", immediate: false }),
    "/hitl/wait": (body, init) => new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (init.signal?.aborted) onAbort();
      else init.signal?.addEventListener("abort", onAbort, { once: true });
    }),
    "/hitl/cancel": () => ({ ok: true, cancelled: true, status: "cancelled" }),
  });
  const hitl = createOpenClawHitl({ cfg: { hitlTools: ["exec"] }, env: WAKE_ENV, fetchImpl });
  const controller = new AbortController();
  const pending = hitl.gateToolCall(
    { toolName: "exec", toolCallId: "call_a", params: {} },
    { agentId: "worker", sessionKey: "s", abortSignal: controller.signal },
  );
  for (let i = 0; i < 100 && !calls.some((c) => c.path === "/hitl/wait"); i++) await sleep(5);
  controller.abort();
  const result = await pending;
  assert.deepEqual(result, { block: true, blockReason: "winch: permission request aborted" });
  for (let i = 0; i < 100 && !calls.some((c) => c.path === "/hitl/cancel"); i++) await sleep(5);
  const cancel = calls.find((c) => c.path === "/hitl/cancel");
  assert.equal(cancel.body.id, "H-abort");
  assert.equal(cancel.body.note, "winch: host tool call aborted");
});
