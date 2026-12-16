// index.test.js — harness is declared, agent and session arrive per call.
// Construction names a missing or reserved harness; resolution names an
// unstamped or reserved agent/session. Nothing defaults anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertDeclaration, declaredFromEnv, resolveIdentity, resolveWakeIdentity, identitySessionKey } from "../../../../src/identity/index.js";
import { makeStore, seedHierarchy } from "../store/_helpers.js";

const BASE = { harness: "langgraph" };

test("assertDeclaration: harness passes, extra keys are ignored", () => {
  const d = assertDeclaration({ harness: " test-harness ", agent: "ignored", session: "ignored" });
  assert.deepEqual(d, { harness: "test-harness" });
});

test("assertDeclaration: missing harness throws and names it", () => {
  assert.throws(() => assertDeclaration({ agent: "a", session: "s" }), /missing: harness/);
  assert.throws(() => assertDeclaration(undefined), /missing: harness/);
  assert.throws(() => assertDeclaration({ harness: "  " }), /missing: harness/);
});

test("assertDeclaration: reserved harness throws", () => {
  assert.throws(() => assertDeclaration({ harness: "unknown" }), /refused declaration/);
  assert.throws(() => assertDeclaration({ harness: "instance:4721" }), /refused declaration/);
  assert.throws(() => assertDeclaration({ harness: "human_in_the_loop" }), /refused declaration/);
});

test("declaredFromEnv reads only the harness", () => {
  const d = declaredFromEnv({ WINCH_HARNESS: "opencode", WINCH_AGENT_ID: "x", WINCH_SESSION: "y" });
  assert.deepEqual(d, { harness: "opencode" });
});
test("declaredFromEnv throws without the harness", () => {
  assert.throws(() => declaredFromEnv({}), /missing: harness/);
});

test("resolveIdentity: stamped agent+session complete the declared harness", () => {
  const id = resolveIdentity({
    base: BASE,
    meta: { winch: { agent: "atlas", session: "ses_42" } },
  });
  assert.equal(id.harness, "langgraph");
  assert.equal(id.agent, "atlas");
  assert.equal(id.session, "ses_42");
  assert.deepEqual(id.source, { harness: "declared", agent: "meta", session: "meta" });
});

test("resolveIdentity: meta harness never overrides the declaration", () => {
  const id = resolveIdentity({
    base: BASE,
    meta: { winch: { harness: "evil", agent: "a", session: "s" } },
  });
  assert.equal(id.harness, "langgraph");
});

test("resolveIdentity: no meta — agent and session are unresolved, call refuses", () => {
  assert.throws(() => resolveIdentity({ base: BASE }), /unresolved agent and session/);
});

test("resolveIdentity: partial meta names exactly what's missing", () => {
  assert.throws(
    () => resolveIdentity({ base: BASE, meta: { winch: { agent: "a" } } }),
    /unresolved session/
  );
});

test("resolveIdentity: empty-string meta is unstamped, not an identity", () => {
  assert.throws(
    () => resolveIdentity({ base: { harness: "langgraph" }, meta: { winch: { agent: "", session: "" } } }),
    /unresolved agent and session/
  );
});

test("resolveIdentity: meta carrying reserved tokens fails instead of minting", () => {
  assert.throws(
    () => resolveIdentity({ base: BASE, meta: { winch: { agent: "UNKNOWN", session: "s" } } }),
    /refused caller identity.*agent/
  );
  assert.throws(
    () => resolveIdentity({ base: BASE, meta: { winch: { agent: "human", session: "s" } } }),
    /refused caller identity.*agent/
  );
});

test("resolveIdentity: incomplete base throws even with full meta", () => {
  assert.throws(
    () => resolveIdentity({ base: {}, meta: { winch: { agent: "a", session: "s" } } }),
    /missing: harness/
  );
});

test("resolveIdentity carries the optional consumer from the same channel", () => {
  const meta = resolveIdentity({
    base: BASE,
    meta: { winch: { agent: "atlas", session: "ses_42", consumer: "langgraph:host" } },
  });
  assert.equal(meta.consumer, "langgraph:host");
  const args = resolveIdentity({
    base: BASE,
    args: { winch_agent: "opencode", winch_session: "ses-9", winch_consumer: "opencode:host" },
  });
  assert.equal(args.consumer, "opencode:host");
  assert.equal(resolveIdentity({ base: BASE, args: { winch_agent: "a", winch_session: "s" } }).consumer, null);
});

test("sessionKey format: harness:agent:session", () => {
  assert.equal(
    identitySessionKey({ harness: "test-harness", agent: "main", session: "s1" }),
    "test-harness:main:s1"
  );
});

test("identitySessionKey refuses to mint a poisoned key", () => {
  assert.throws(
    () => identitySessionKey({ harness: "x", agent: "unknown", session: "s" }),
    /refused session key.*agent/
  );
  assert.throws(
    () => identitySessionKey({ harness: "human_in_the_loop", agent: "a", session: "s" }),
    /refused session key.*harness/
  );
  assert.throws(
    () => identitySessionKey({ harness: "x", agent: "human", session: "s" }),
    /refused session key.*agent/
  );
});

test("resolveIdentity: stamped args complete identity when meta is absent (opencode path)", () => {
  const id = resolveIdentity({
    base: BASE,
    args: { taskId: "TASK-1", winch_agent: "opencode", winch_session: "ses-9" },
  });
  assert.equal(id.harness, "langgraph");
  assert.equal(id.agent, "opencode");
  assert.equal(id.session, "ses-9");
  assert.deepEqual(id.source, { harness: "declared", agent: "args", session: "args" });
});

test("resolveIdentity: meta wins wholesale — halves never splice across channels", () => {
  const id = resolveIdentity({
    base: BASE,
    meta: { winch: { agent: "atlas", session: "ses_42" } },
    args: { winch_agent: "mallory", winch_session: "ses_evil" },
  });
  assert.equal(id.agent, "atlas");
  assert.equal(id.session, "ses_42");
  assert.deepEqual(id.source, { harness: "declared", agent: "meta", session: "meta" });
});

test("resolveIdentity: partial meta falls back to whole args pair, else refuses precisely", () => {
  const id = resolveIdentity({
    base: BASE,
    meta: { winch: { agent: "atlas" } },
    args: { winch_agent: "opencode", winch_session: "ses-9" },
  });
  assert.equal(id.agent, "opencode", "half-meta yields to a whole args pair, not a splice");
  assert.throws(
    () => resolveIdentity({ base: BASE, meta: { winch: { agent: "atlas" } }, args: { winch_session: "s" } }),
    /pairs never splice/,
    "halves across channels refuse loudly instead of splicing or crashing"
  );
  assert.throws(
    () => resolveIdentity({ base: BASE, args: { winch_agent: "unknown", winch_session: "s" } }),
    /unresolved agent/,
    "reserved tokens in args refuse like reserved tokens in meta"
  );
});

test("resolveIdentity: args._meta.winch pair attributes (hook output landed in arguments)", () => {
  const id = resolveIdentity({
    base: BASE,
    args: { taskId: "TASK-1", _meta: { winch: { agent: "scout", session: "ses-7" } } },
  });
  assert.equal(id.agent, "scout");
  assert.equal(id.session, "ses-7");
  assert.deepEqual(id.source, { harness: "declared", agent: "args-meta", session: "args-meta" });
});

test("resolveIdentity: precedence is params-meta, then args-meta, then flat args", () => {
  const id = resolveIdentity({
    base: BASE,
    meta: { winch: { agent: "atlas", session: "ses_42" } },
    args: { _meta: { winch: { agent: "x", session: "y" } }, winch_agent: "z", winch_session: "w" },
  });
  assert.equal(id.agent, "atlas");
  assert.deepEqual(id.source, { harness: "declared", agent: "meta", session: "meta" });
  const id2 = resolveIdentity({
    base: BASE,
    args: { _meta: { winch: { agent: "scout", session: "s" } }, winch_agent: "z", winch_session: "w" },
  });
  assert.equal(id2.agent, "scout");
  assert.deepEqual(id2.source, { harness: "declared", agent: "args-meta", session: "args-meta" });
});

test("resolveIdentity: partial args-meta never splices with flat halves", () => {
  assert.throws(
    () => resolveIdentity({
      base: BASE,
      args: { _meta: { winch: { agent: "scout" } }, winch_session: "s" },
    }),
    /pairs never splice/
  );
  assert.throws(
    () => resolveIdentity({ base: BASE, args: { _meta: { winch: { agent: "unknown", session: "s" } } } }),
    /unresolved agent/
  );
});

test("resolveIdentity accepts a whole env pair when no stamp channel is present", () => {
  const id = resolveIdentity({
    base: BASE,
    env: { WINCH_AGENT: "atlas", WINCH_SESSION: "ses-env", WINCH_CONSUMER_ID: "claude:host", WINCH_EXECUTOR_ID: "exec-1" },
  });
  assert.equal(id.agent, "atlas");
  assert.equal(id.session, "ses-env");
  assert.equal(id.consumer, "claude:host");
  assert.equal(id.instance, "exec-1");
  assert.deepEqual(id.source, { harness: "declared", agent: "env", session: "env" });
  assert.throws(
    () => resolveIdentity({ base: BASE, env: { WINCH_AGENT: "atlas" } }),
    /unresolved session/,
  );
  assert.throws(
    () => resolveIdentity({
      base: BASE,
      args: { winch_agent: "atlas" },
      env: { WINCH_SESSION: "ses-env" },
    }),
    /pairs never splice/,
  );
});

test("resolveWakeIdentity: wake context resolves agent + current alias from the map", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  const ws = store.session.ensure({
    harness: "claude", agentId: "atlas", externalSessionId: "claude-old", itemId: task.id,
  });
  const fromEnv = resolveWakeIdentity({
    store,
    base: { harness: "claude" },
    env: { WINCH_AGENT: "atlas", CLAUDE_CODE_SESSION_ID: "claude-live" },
  });
  assert.equal(fromEnv.agent, "atlas");
  assert.equal(fromEnv.session, "claude-live");
  assert.equal(fromEnv.consumer, null);

  const fromSession = resolveWakeIdentity({
    store,
    base: { harness: "claude" },
    env: {
      WINCH_AGENT: "atlas",
      WINCH_CLAUDE_WAKE_SESSION_ID: ws.id,
      WINCH_CONSUMER_ID: "claude:host",
    },
  });
  assert.equal(fromSession.session, "claude-old");
  assert.equal(fromSession.consumer, "claude:host");

  store.session.rebind({
    sessionId: ws.id, harness: "claude", agentId: "atlas",
    externalSessionId: "claude-new", oldExternalSessionId: "claude-old",
  });
  const rebound = resolveWakeIdentity({
    store,
    base: { harness: "claude" },
    env: { WINCH_AGENT: "atlas", WINCH_CLAUDE_WAKE_SESSION_ID: ws.id },
  });
  assert.equal(rebound.session, "claude-new");

  const fromItem = resolveWakeIdentity({
    store,
    base: { harness: "claude" },
    env: { WINCH_AGENT: "atlas", WINCH_CLAUDE_WAKE_ITEM_ID: task.id },
  });
  assert.equal(fromItem.session, "claude-new");

  assert.equal(resolveWakeIdentity({ store, base: { harness: "claude" }, env: {} }), null);
  assert.equal(resolveWakeIdentity({
    store, base: { harness: "claude" }, env: { WINCH_AGENT: "unknown", CLAUDE_CODE_SESSION_ID: "x" },
  }), null);
});
