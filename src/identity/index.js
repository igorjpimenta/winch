// identity/index.js — harness declared, agent and session stamped per call.
//
// One thing is declared, two things arrive with the work. The server is
// CONSTRUCTED with the harness it serves (each MCP entry names its own
// consumer); the agent and session of each call
// are the calling harness's job to stamp — via the before_tool_call
// companion plugin — exactly the way lineage attributes per-call cost to an
// agent and a session instead of a configured default.
//
// Nothing here defaults, ever: an unnamed harness refuses construction, and
// an unstamped call refuses execution. A key that cannot say which harness
// and which of its calls it belongs to would poison claims.

import { isReservedLayer } from "./reserved.js";

// A usable layer names something: non-empty, and neither of the two tokens
// no key may carry ("unknown", "instance:*"). Assignment sentinels are
// reserved targets, so a caller can never mint a key from one either.
function isUsableLayer(layer, v) {
  return (
    typeof v === "string" &&
    v.trim() !== "" &&
    !/^(unknown|instance:.*)$/i.test(v.trim()) &&
    !isReservedLayer(layer, v)
  );
}

/** Throw unless the triple is usable. `who` names the entry point —
 * declaration (construction), resolved identity (per request), caller
 * identity (direct tool entry), session key (the mint itself). */
export function assertCleanTriple(id, who = "identity") {
  const bad = ["harness", "agent", "session"].filter((k) => !isUsableLayer(k, id?.[k]));
  if (bad.length > 0) {
    throw new Error(`winch: refused ${who} (bad layers: ${bad.join(", ")}). Provide real harness/agent/session values.`);
  }
  return { harness: id.harness.trim(), agent: id.agent.trim(), session: id.session.trim() };
}

/** Declaration = a usable harness, plus the usage line constructors hit.
 * Missing and reserved refuse differently on purpose: the first tells the
 * operator what to add, the second that the value itself can never identify.
 * Both are the same predicate — no separate reserved-token code path. */
export function assertDeclaration(base) {
  const h = typeof base?.harness === "string" ? base.harness.trim() : "";
  if (h === "") {
    throw new Error(
      "winch: identity declaration incomplete (missing: harness). " +
        "Declare the consumer at construction — CLI: WINCH_HARNESS env " +
        "(stdio) / X-Winch-Harness header (HTTP); " +
        "embedders: startMcpServer({ base: { harness } }). " +
        "Agent and session are never declared: they arrive per call."
    );
  }
  if (/^(unknown|instance:.*)$/i.test(h) || isReservedLayer("harness", h)) {
    throw new Error(
      `winch: refused declaration (reserved: harness). ` +
        `"${h}" cannot identify a consumer — declare the real harness name.`
    );
  }
  return { harness: h };
}

/** Build a declaration from environment variables (the CLI path). */
export function declaredFromEnv(env = process.env) {
  return assertDeclaration({ harness: env.WINCH_HARNESS });
}

/**
 * Per-request identity: the declared harness, plus the agent and session the
 * calling harness stamped on this call. Three trusted channels, in order:
 * `_meta.winch` (a companion with request-params access, e.g. openclaw),
 * `args._meta.winch` (a companion whose output lands inside arguments —
 * same twin, different dispatch shape), `winch_agent`/`winch_session` args
 * (a companion limited to flat args mutation, e.g. opencode — sound only
 * over stdio, where the spawner is the sole peer). The first wholly-usable
 * pair wins; halves never splice across channels. Anything else refuses —
 * the hook layer owns stamping, not config, and unidentified callers are
 * never given keys.
 */
export function resolveIdentity({ meta, args, base, env = null }) {
  const declared = assertDeclaration(base);
  const m = meta?.winch ?? meta ?? null;
  const am = args?._meta?.winch ?? null;
  const usable = (layer, v) => (isUsableLayer(layer, v) ? String(v).trim() : null);
  const mAgent = usable("agent", m?.agent), mSession = usable("session", m?.session);
  const amAgent = usable("agent", am?.agent), amSession = usable("session", am?.session);
  const aAgent = usable("agent", args?.winch_agent), aSession = usable("session", args?.winch_session);
  const eAgent = usable("agent", env?.WINCH_AGENT), eSession = usable("session", env?.WINCH_SESSION);
  const mConsumer = usable("consumer", m?.consumer), amConsumer = usable("consumer", am?.consumer);
  const aConsumer = usable("consumer", args?.winch_consumer);
  const eConsumer = usable("consumer", env?.WINCH_CONSUMER_ID);
  const mInstance = usable("instance", m?.instance), amInstance = usable("instance", am?.instance);
  const aInstance = usable("instance", args?.winch_instance);
  const eInstance = usable("instance", env?.WINCH_EXECUTOR_ID);
  // Whole pairs only: halves never splice across channels, so no call can
  // assemble an identity across trust boundaries.
  const pair = (mAgent && mSession)
    ? { agent: mAgent, session: mSession, source: "meta" }
    : (amAgent && amSession)
      ? { agent: amAgent, session: amSession, source: "args-meta" }
      : (aAgent && aSession)
        ? { agent: aAgent, session: aSession, source: "args" }
        : (eAgent && eSession)
          ? { agent: eAgent, session: eSession, source: "env" }
          : null;
  if (!pair) {
    const anyAgent = mAgent || amAgent || aAgent || eAgent;
    const anySession = mSession || amSession || aSession || eSession;
    if (anyAgent && anySession) {
      throw new Error(
        "winch: refused caller identity (halves in different channels — pairs never splice). " +
          "Stamp a whole agent+session in one channel: _meta.winch, winch_agent/winch_session args, or trusted env."
      );
    }
    const bad = [];
    if (!anyAgent) bad.push("agent");
    if (!anySession) bad.push("session");
    throw new Error(
      `winch: refused caller identity (unresolved ${bad.join(" and ")}). ` +
        "The calling harness must stamp agent and session on each call — " +
        "via _meta.winch where reachable, else stamped winch_agent/winch_session args. " +
        "Unidentified callers fail; they are never given default keys."
    );
  }
  const consumer = pair.source === "meta" ? mConsumer
    : pair.source === "args-meta" ? amConsumer
      : pair.source === "args" ? aConsumer
        : eConsumer;
  const instance = pair.source === "meta" ? mInstance
    : pair.source === "args-meta" ? amInstance
      : pair.source === "args" ? aInstance
        : eInstance;
  return {
    harness: declared.harness,
    agent: pair.agent,
    session: pair.session,
    consumer: consumer ?? null,
    instance: instance ?? null,
    source: { harness: "declared", agent: pair.source, session: pair.source },
  };
}

// Claim key: one slot per harness×agent×session triple. The mint
// point is guarded too, so a key the constructor and resolver both missed
// still fails here — nowhere mints a poisoned key.
export function identitySessionKey(id) {
  const clean = assertCleanTriple(id, "session key");
  return `${clean.harness}:${clean.agent}:${clean.session}`;
}


// Wake permission prompts can arrive before any stamped channel exists: the
// bundled stdio permission host resolves identity from the wake spawn env.
// When the env has no whole WINCH_SESSION pair, fall back to the wake context
// marker + agent by reading the authoritative alias map; never synthesize a
// default or accept half a pair from args.
export function resolveWakeIdentity({ store, base, env = process.env }) {
  const declared = assertDeclaration(base);
  const usable = (layer, v) => (isUsableLayer(layer, v) ? String(v).trim() : null);
  const agent = usable("agent", env?.WINCH_AGENT);
  if (!agent) return null;
  const consumer = usable("consumer", env?.WINCH_CONSUMER_ID ?? env?.WINCH_CLAUDE_WAKE_CONSUMER_ID) ?? null;
  const instance = usable("instance", env?.WINCH_EXECUTOR_ID) ?? null;
  const harness = declared.harness;
  const claudeSession = usable("session", env?.CLAUDE_CODE_SESSION_ID);
  if (claudeSession) {
    return {
      harness, agent, session: claudeSession, consumer, instance,
      source: { harness: "declared", agent: "wake-context", session: "wake-context" },
    };
  }
  const sessionIdEnv = usable("session", env?.WINCH_CLAUDE_WAKE_SESSION_ID);
  if (sessionIdEnv) {
    const ws = store.db.prepare(
      "SELECT * FROM work_sessions WHERE id=? AND harness=? AND agent_id=?"
    ).get(sessionIdEnv, harness, agent);
    if (ws) {
      const current = store.session.current(ws.id);
      if (current?.external_session_id) {
        return {
          harness, agent, session: current.external_session_id, consumer, instance,
          source: { harness: "declared", agent: "wake-context", session: "wake-context" },
        };
      }
    }
  }
  const itemId = usable("item", env?.WINCH_CLAUDE_WAKE_ITEM_ID);
  if (itemId) {
    const row = store.db.prepare(`
      SELECT wse.external_session_id
        FROM work_session_external_ids wse
        JOIN work_sessions ws ON ws.id = wse.session_id
       WHERE ws.item_id=? AND ws.harness=? AND ws.agent_id=? AND wse.is_current=1
       ORDER BY ws.created_at DESC LIMIT 1
    `).get(itemId, harness, agent);
    if (row?.external_session_id) {
      return {
        harness, agent, session: row.external_session_id, consumer, instance,
        source: { harness: "declared", agent: "wake-context", session: "wake-context" },
      };
    }
  }
  return null;
}
