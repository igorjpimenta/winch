import { test } from "node:test";
import assert from "node:assert/strict";
import {
  attachOpenCodeHitl,
  buildQuestionPollInput,
  createOpenCodeHitlBridge,
  evaluatePermissionEvent,
  isWakeChild,
  mapFormAnswers,
} from "../../../../../../plugins/adapters/opencode/winch/hitl.js";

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
    const payload = result?.__body ?? result;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    };
  };
  return { calls, fetchImpl };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const FORM = {
  id: "frm_1",
  sessionID: "ses_1",
  title: "Questions",
  metadata: { kind: "question", tool: { messageID: "msg_1", id: "call_1" } },
  fields: [
    {
      key: "q0", title: "Color", description: "Which color?", type: "string",
      options: [{ value: "Red", label: "Red" }, { value: "Blue", label: "Blue" }], custom: true,
    },
    {
      key: "q1", title: "Pick", description: "Pick one", type: "multiselect",
      options: [{ value: "a", label: "A" }, { value: "b", label: "B" }],
    },
    { key: "q2", title: "Count", description: "How many?", type: "number" },
    { key: "q3", title: "Sure", description: "Sure?", type: "boolean" },
  ],
};

test("wake guard accepts either wake env marker", () => {
  assert.equal(isWakeChild({}), false);
  assert.equal(isWakeChild({ WINCH_WAKE_SESSION_ID: "WS-1" }), true);
  assert.equal(isWakeChild({ WINCH_WAKE_ITEM_ID: "TASK-1" }), true);
});

test("question forms map to winch poll questions and answers map back to field keys", () => {
  const input = buildQuestionPollInput(FORM);
  assert.equal(input.title, "Questions");
  assert.deepEqual(input.questions.map((q) => ({
    key: q.key, question: q.question, header: q.header, custom: q.custom ?? false,
    multiple: q.multiple ?? false, options: q.options ?? null,
  })), [
    { key: "q0", question: "Which color?", header: "Color", custom: true, multiple: false, options: [{ label: "Red" }, { label: "Blue" }] },
    { key: "q1", question: "Pick one", header: "Pick", custom: false, multiple: true, options: [{ label: "A" }, { label: "B" }] },
    { key: "q2", question: "How many?", header: "Count", custom: false, multiple: false, options: null },
    { key: "q3", question: "Sure?", header: "Sure", custom: false, multiple: false, options: null },
  ]);
  assert.deepEqual(mapFormAnswers(FORM, input.questions, {
    "Which color?": "Green",
    "Pick one": ["A"],
    "How many?": "3",
    "Sure?": "true",
  }), { q0: "Green", q1: ["a"], q2: 3, q3: true });
  assert.deepEqual(mapFormAnswers(FORM, input.questions, { Color: "Blue", Pick: ["B"] }), {
    q0: "Blue", q1: ["b"],
  });
});

test("permission evaluate allows, denies, and leaves non-ask effects untouched", async () => {
  const allocated = [];
  const { calls, fetchImpl } = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H1", immediate: false }),
    "/hitl/wait": () => ({ ok: true, decision: { behavior: "allow", updatedInput: {} } }),
  });
  const agents = new Map([["ses_1", "worker"]]);
  const bridge = createOpenCodeHitlBridge({
    harness: "opencode",
    consumerId: "oc:host",
    agents,
    env: { WINCH_DISPATCH_URL: "http://winch.test", WINCH_DISPATCH_TOKEN: "tok" },
    fetchImpl,
  });
  const event = {
    sessionID: "ses_1", action: "bash", resources: ["ls"], metadata: { command: "ls" }, effect: "ask",
  };
  await evaluatePermissionEvent({ event, bridge, toolUseId: "perm-1" });
  assert.equal(event.effect, "allow");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].path, "/hitl/open");
  assert.equal(calls[0].headers.authorization, "Bearer tok");
  assert.deepEqual(calls[0].body, {
    kind: "permission", harness: "opencode", agentId: "worker", externalSessionId: "ses_1",
    consumerId: "oc:host", toolUseId: "perm-1", toolName: "bash",
    input: { action: "bash", resources: ["ls"], metadata: { command: "ls" } },
  });
  assert.deepEqual(calls[1].body, { id: "H1" });

  const deny = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H2", immediate: false }),
    "/hitl/wait": () => ({ ok: true, decision: { behavior: "deny", message: "no way", interrupt: false } }),
  });
  const denyBridge = createOpenCodeHitlBridge({
    harness: "opencode",
    agents,
    env: { WINCH_DISPATCH_URL: "http://winch.test" },
    fetchImpl: deny.fetchImpl,
  });
  const denied = { sessionID: "ses_1", action: "edit", resources: ["a.js"], effect: "ask" };
  await evaluatePermissionEvent({ event: denied, bridge: denyBridge, toolUseId: "perm-2" });
  assert.equal(denied.effect, "deny");
  assert.equal(denied.message, "no way");

  const untouched = { sessionID: "ses_1", action: "read", resources: ["x"], effect: "allow" };
  await evaluatePermissionEvent({ event: untouched, bridge, toolUseId: "perm-3" });
  assert.deepEqual(untouched, { sessionID: "ses_1", action: "read", resources: ["x"], effect: "allow" });
  assert.equal(calls.length, 2, "non-ask effects never hit winch");

  const question = { sessionID: "ses_1", action: "question", resources: ["*"], effect: "ask" };
  await evaluatePermissionEvent({ event: question, bridge, toolUseId: "perm-4" });
  assert.equal(question.effect, "allow", "question form bridge owns the decision");
  assert.equal(calls.length, 2);

  const before = calls.length;
  const preClaim = fakeServer({
    "/hitl/open": () => ({
      ok: true, id: null, immediate: true,
      decision: { behavior: "deny", message: "claim or accept the wake before requesting tools", interrupt: false },
    }),
  });
  const preBridge = createOpenCodeHitlBridge({
    harness: "opencode",
    agents,
    env: { WINCH_DISPATCH_URL: "http://winch.test" },
    fetchImpl: preClaim.fetchImpl,
  });
  const blocked = { sessionID: "ses_1", action: "bash", resources: ["rm"], effect: "ask" };
  await evaluatePermissionEvent({ event: blocked, bridge: preBridge, toolUseId: "perm-5" });
  assert.equal(preClaim.calls.length, 1);
  assert.equal(blocked.effect, "deny");
  assert.match(blocked.message, /claim or accept the wake/);
  assert.equal(calls.length, before);
  assert.deepEqual(allocated, []);
});

test("permission bridge failures fail closed", async () => {
  const warnings = [];
  const logger = { warn: (line) => warnings.push(line) };
  const bridge = createOpenCodeHitlBridge({
    harness: "opencode",
    agents: new Map([["ses_1", "worker"]]),
    env: { WINCH_DISPATCH_URL: "http://winch.test" },
    logger,
    fetchImpl: async () => { throw new Error("connection refused"); },
  });
  const event = { sessionID: "ses_1", action: "bash", resources: ["ls"], effect: "ask" };
  await evaluatePermissionEvent({ event, bridge, logger, toolUseId: "perm-fail" });
  assert.equal(event.effect, "deny");
  assert.match(event.message, /permission request failed: connection refused/);
  assert.equal(warnings.length, 1);
});

test("question form replies with mapped answers and cancels when denied", async () => {
  const wait = deferred();
  const { calls, fetchImpl } = fakeServer({
    "/hitl/open": (body) => {
      if (body.toolUseId === "frm_immediate") {
        return {
          ok: true, id: null, immediate: true,
          decision: { behavior: "deny", message: "claim or accept the wake before requesting tools", interrupt: false },
        };
      }
      return { ok: true, id: "H-poll", immediate: false };
    },
    "/hitl/wait": () => wait.promise,
    "/hitl/cancel": () => ({ ok: true, cancelled: true, status: "cancelled" }),
  });
  let permissionHook = null;
  const replies = [];
  const cancels = [];
  const ctx = {
    permission: { hook: async (name, cb) => { assert.equal(name, "evaluate"); permissionHook = cb; } },
    session: {
      form: {
        reply: async (payload) => { replies.push(payload); },
        cancel: async (payload) => { cancels.push(payload); },
      },
    },
  };
  const env = { WINCH_WAKE_ITEM_ID: "TASK-1", WINCH_AGENT: "worker", WINCH_DISPATCH_URL: "http://winch.test" };
  const hitl = await attachOpenCodeHitl({
    ctx,
    harness: "opencode",
    consumerId: "oc:host",
    agents: new Map([["ses_1", "worker"]]),
    env,
    fetchImpl,
  });
  assert.ok(hitl);
  assert.equal(typeof permissionHook, "function");

  hitl.onFormCreated(FORM);
  for (let i = 0; i < 100 && !calls.some((c) => c.path === "/hitl/wait"); i++) await sleep(5);
  wait.resolve({
    ok: true,
    decision: {
      behavior: "allow",
      updatedInput: { answers: { "Which color?": "Green", "Pick one": ["A"] } },
    },
  });
  for (let i = 0; i < 100 && replies.length === 0; i++) await sleep(5);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0], {
    sessionID: "ses_1",
    formID: "frm_1",
    answer: { q0: "Green", q1: ["a"] },
  });
  assert.equal(cancels.length, 0);

  hitl.onFormCreated({ ...FORM, id: "frm_immediate", metadata: { kind: "question" } });
  for (let i = 0; i < 100 && cancels.length === 0; i++) await sleep(5);
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].formID, "frm_immediate");
  assert.match(cancels[0].message, /claim or accept the wake/);
  hitl.dispose();
});

test("host form settle aborts the waiter and cancels its winch row", async () => {
  const { calls, fetchImpl } = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H-cancel", immediate: false }),
    "/hitl/wait": (body, init) => new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (init.signal?.aborted) onAbort();
      else init.signal?.addEventListener("abort", onAbort, { once: true });
    }),
    "/hitl/cancel": () => ({ ok: true, cancelled: true, status: "cancelled" }),
  });
  const replies = [];
  const cancels = [];
  const ctx = {
    permission: { hook: async () => {} },
    session: {
      form: {
        reply: async (payload) => { replies.push(payload); },
        cancel: async (payload) => { cancels.push(payload); },
      },
    },
  };
  const hitl = await attachOpenCodeHitl({
    ctx,
    harness: "opencode",
    agents: new Map([["ses_1", "worker"]]),
    env: { WINCH_WAKE_ITEM_ID: "TASK-1", WINCH_DISPATCH_URL: "http://winch.test" },
    fetchImpl,
  });
  hitl.onFormCreated(FORM);
  for (let i = 0; i < 100 && !calls.some((c) => c.path === "/hitl/wait"); i++) await sleep(5);
  hitl.onFormSettled({ id: "frm_1", sessionID: "ses_1" });
  for (let i = 0; i < 100 && !calls.some((c) => c.path === "/hitl/cancel"); i++) await sleep(5);
  const cancelCall = calls.find((c) => c.path === "/hitl/cancel");
  assert.deepEqual(cancelCall.body, { id: "H-cancel", note: "host form settled" });
  assert.equal(replies.length, 0);
  assert.equal(cancels.length, 0, "host already settled the form; winch must not touch it");
  hitl.dispose();
});

test("interactive OpenCode sessions never register the HITL bridge", async () => {
  let hookCalled = false;
  const ctx = {
    permission: { hook: async () => { hookCalled = true; } },
  };
  const hitl = await attachOpenCodeHitl({ ctx, env: {}, fetchImpl: async () => { throw new Error("no fetch"); } });
  assert.equal(hitl, null);
  assert.equal(hookCalled, false);
});

test("winch tool asks are never gated and the event id is the stable tool-use id", async () => {
  const { calls, fetchImpl } = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H-stable", immediate: false }),
    "/hitl/wait": () => ({ ok: true, decision: { behavior: "allow", updatedInput: {} } }),
  });
  const bridge = createOpenCodeHitlBridge({
    harness: "opencode",
    agents: new Map([["ses_1", "worker"]]),
    env: { WINCH_DISPATCH_URL: "http://winch.test" },
    fetchImpl,
  });
  const winchAsk = { sessionID: "ses_1", action: "winch__backlog_claim", resources: [], effect: "ask" };
  await evaluatePermissionEvent({ event: winchAsk, bridge });
  assert.equal(winchAsk.effect, "allow", "winch tool calls bypass the winch gate");
  assert.equal(calls.length, 0);

  const event = { id: "perm-event-1", sessionID: "ses_1", action: "bash", resources: ["ls"], effect: "ask" };
  await evaluatePermissionEvent({ event, bridge });
  await evaluatePermissionEvent({
    event: { id: "perm-event-1", sessionID: "ses_1", action: "bash", resources: ["ls"], effect: "ask" },
    bridge,
  });
  assert.equal(calls.filter((c) => c.path === "/hitl/open").length, 2);
  for (const call of calls.filter((c) => c.path === "/hitl/open")) {
    assert.equal(call.body.toolUseId, "perm-event-1", "retries reuse the event's stable id");
  }
});

test("permission timeout, host abort and dispose cancel the row and fail closed", async () => {
  // The gate timer is unref'd so a host can exit while a permission waits;
  // hold the loop open here so the test observes the timeout firing.
  const hold = setInterval(() => {}, 25);
  const makeServer = () => fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H-wait", immediate: false }),
    "/hitl/wait": (body, init) => new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (init.signal?.aborted) onAbort();
      else init.signal?.addEventListener("abort", onAbort, { once: true });
    }),
    "/hitl/cancel": () => ({ ok: true, cancelled: true }),
  });
  let permissionHook = null;
  const ctx = {
    permission: { hook: async (name, cb) => { assert.equal(name, "evaluate"); permissionHook = cb; } },
  };
  const env = { WINCH_WAKE_ITEM_ID: "TASK-1", WINCH_AGENT: "worker", WINCH_DISPATCH_URL: "http://winch.test" };
  try {

  {
    const { calls, fetchImpl } = makeServer();
    const hitl = await attachOpenCodeHitl({ ctx, cfg: { hitlTimeoutMs: 1000 }, agents: new Map([["ses_1", "worker"]]), env, fetchImpl });
    const event = { sessionID: "ses_1", action: "bash", resources: ["ls"], effect: "ask" };
    await permissionHook(event);
    assert.equal(event.effect, "deny");
    assert.match(event.message, /timed out/);
    const cancel = calls.find((c) => c.path === "/hitl/cancel");
    assert.ok(cancel);
    assert.equal(cancel.body.id, "H-wait");
    assert.match(cancel.body.note, /timed out/);
    hitl.dispose();
  }

  {
    const { calls, fetchImpl } = makeServer();
    const hitl = await attachOpenCodeHitl({ ctx, cfg: {}, agents: new Map([["ses_1", "worker"]]), env, fetchImpl });
    const controller = new AbortController();
    const event = { sessionID: "ses_1", action: "edit", resources: ["a.js"], effect: "ask" };
    const pending = permissionHook(event, { signal: controller.signal });
    for (let i = 0; i < 100 && !calls.some((c) => c.path === "/hitl/wait"); i++) await sleep(5);
    controller.abort();
    await pending;
    assert.equal(event.effect, "deny");
    assert.match(event.message, /aborted/);
    const cancel = calls.find((c) => c.path === "/hitl/cancel");
    assert.ok(cancel);
    assert.match(cancel.body.note, /aborted/);
    hitl.dispose();
  }

  {
    const { calls, fetchImpl } = makeServer();
    const hitl = await attachOpenCodeHitl({ ctx, cfg: {}, agents: new Map([["ses_1", "worker"]]), env, fetchImpl });
    const event = { sessionID: "ses_1", action: "bash", resources: ["rm"], effect: "ask" };
    const pending = permissionHook(event);
    for (let i = 0; i < 100 && !calls.some((c) => c.path === "/hitl/wait"); i++) await sleep(5);
    hitl.dispose();
    await pending;
    assert.equal(event.effect, "deny");
    assert.match(event.message, /session closed/);
    const cancel = calls.find((c) => c.path === "/hitl/cancel");
    assert.ok(cancel);
    assert.equal(cancel.body.id, "H-wait");
    assert.match(cancel.body.note, /session closed/);
  }
  } finally {
    clearInterval(hold);
  }
});

test("attach catches up pending question forms from form.list", async () => {
  const { calls, fetchImpl } = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H-list", immediate: false }),
    "/hitl/wait": (body, init) => new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (init.signal?.aborted) onAbort();
      else init.signal?.addEventListener("abort", onAbort, { once: true });
    }),
    "/hitl/cancel": () => ({ ok: true, cancelled: true }),
  });
  const ctx = {
    session: { form: { list: async () => [FORM] } },
  };
  const hitl = await attachOpenCodeHitl({
    ctx,
    harness: "opencode",
    agents: new Map([["ses_1", "worker"]]),
    env: { WINCH_WAKE_ITEM_ID: "TASK-1", WINCH_DISPATCH_URL: "http://winch.test" },
    fetchImpl,
  });
  for (let i = 0; i < 100 && !calls.some((c) => c.path === "/hitl/wait"); i++) await sleep(5);
  const open = calls.find((c) => c.path === "/hitl/open");
  assert.ok(open, "an already-open question form is bridged");
  assert.equal(open.body.kind, "poll");
  assert.equal(open.body.toolUseId, "frm_1");
  hitl.dispose();
  await hitl.waiters.get("frm_1")?.task?.catch?.(() => {});
});

test("legacy server permission.ask hook uses the same bridge and fails closed", async () => {
  const { calls, fetchImpl } = fakeServer({
    "/hitl/open": () => ({ ok: true, id: "H-legacy", immediate: false }),
    "/hitl/wait": () => ({ ok: true, decision: { behavior: "allow", updatedInput: {} } }),
    "/hitl/cancel": () => ({ ok: true }),
  });
  const hooks = {};
  const runtime = await attachLegacyOpenCodeHitlCompat(hooks, fetchImpl);
  assert.ok(runtime);
  const output = { status: "ask" };
  await hooks["permission.ask"]({ id: "perm-1", callID: "call-9", sessionID: "ses_1", type: "bash", pattern: "ls", metadata: { command: "ls" } }, output);
  assert.equal(output.status, "allow");
  assert.equal(calls[0].path, "/hitl/open");
  assert.equal(calls[0].body.toolUseId, "call-9");
  assert.equal(calls[0].body.toolName, "bash");
  assert.deepEqual(calls[0].body.input, { action: "bash", resources: ["ls"], metadata: { command: "ls" } });

  const before = calls.length;
  const winchOut = { status: "ask" };
  await hooks["permission.ask"]({ id: "perm-2", sessionID: "ses_1", type: "winch__backlog_claim" }, winchOut);
  assert.equal(winchOut.status, "allow");
  assert.equal(calls.length, before, "winch tools are not gated");
  runtime.dispose();
});

async function attachLegacyOpenCodeHitlCompat(hooks, fetchImpl) {
  const mod = await import("../../../../../../plugins/adapters/opencode/winch/hitl.js");
  return mod.attachLegacyOpenCodeHitl({
    hooks,
    harness: "opencode",
    env: { WINCH_WAKE_ITEM_ID: "TASK-1", WINCH_AGENT: "worker", WINCH_DISPATCH_URL: "http://winch.test" },
    fetchImpl,
  });
}
