import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { buildWinchMeta } from "./meta.js";
import { createWakeGuard, postSettle, registerReceiver, startDispatch, DEFAULT_DISPATCH_URL } from "./dispatch.js";
import { accumulateUsage, carriesItemId, llmOutputUsage, remember, reportReplyUsage } from "./usage.js";
import { reportGhInvocation } from "./tool-use.js";
import { buildWake } from "./wake.js";
import { hostname } from "node:os";

// One process, several plugin instances: they reconcile the same core, so the
// dedupe table is shared or every instance spawns its own child per attempt.
const inFlight = new Map();

const configSchemaProperties = {
  dispatchEnabled: {
    type: "boolean",
    description: "Accept wake webhooks and reconcile assigned in-progress work. Default true.",
  },
  dispatchPublicBaseUrl: {
    type: "string",
    description: "Gateway address winch can reach, e.g. http://127.0.0.1:18789. Used to register the wake route.",
  },
  winchHarness: {
    type: "string",
    description: "Harness name for identity and dispatch (must match WINCH_HARNESS). Default: openclaw.",
  },
  winchExecutorId: {
    type: "string",
    description: "Unique executor id for this connection. Default: WINCH_EXECUTOR_ID.",
  },
  winchConsumerId: {
    type: "string",
    description: "Stable consumer id shared by this gateway's executors. Default: harness:hostname.",
  },
  dispatchReconcileMs: {
    type: "integer",
    description: "Reconcile interval in milliseconds. Default: 30000.",
  },
  dispatchOpenclawBin: {
    type: "string",
    description: "OpenClaw CLI entry used to start a wake session (default: the shim beside the gateway entry).",
  },
};

// Mechanics: before_tool_call runs before MCP dispatch, and this hook returns
// a full replacement of event.params with _meta.winch set unconditionally on
// every winch tool call. A call without a resolvable session/agent returns
// undefined and is refused by the server; the model cannot supply identity.
function registerWinchCallHooks(api, { harness, consumerId, executorId, engaged, runs }) {
  api.on("before_tool_call", (event, ctx) => {
    const stamp = buildWinchMeta(event, ctx, harness, consumerId, executorId);
    // Only sessions that have made a winch call are bound to an item, so only
    // those carry usage the server can attribute.
    if (stamp && carriesItemId(stamp.params)) remember(engaged, stamp.params._meta.winch.session);
    reportGhInvocation({
      toolName: event?.toolName ?? ctx?.toolName,
      args: event?.params,
      harness,
      agent: ctx?.agentId ?? event?.agentId ?? null,
      session: ctx?.sessionKey ?? ctx?.sessionId ?? ctx?.runId ?? event?.sessionId ?? event?.runId ?? null,
      callRef: event?.toolCallId ?? event?.callId ?? event?.id ?? ctx?.toolCallId ?? ctx?.callId ?? null,
      logger: api.logger,
    });
    return stamp;
  });
  api.on("llm_output", (event, ctx) => {
    const snap = llmOutputUsage(event, ctx);
    if (snap) accumulateUsage(runs, snap);
  });
}

function registerEventHooks(api, { harness, consumerId, executorId, engaged, runs }) {
  if (typeof api.on !== "function") {
    api.logger.warn("winch: api.on unavailable; identity and usage hooks not registered");
    return false;
  }
  registerWinchCallHooks(api, { harness, consumerId, executorId, engaged, runs });
  return true;
}

// Per-run token sums flush at agent_end (once per run) and on
// reply_payload_sending as a fallback, gated on engagement.
function registerFlushHooks(api, flush) {
  api.on("agent_end", (event, ctx) => {
    flush(ctx?.sessionKey ?? event?.sessionKey ?? null, { runId: event?.runId ?? ctx?.runId ?? null });
  });
  // Fires on agent-command replies too, but without usageState there; kept
  // as the inbound-path fallback where the host does attach a snapshot.
  // The hook returns nothing so the payload is delivered unchanged.
  api.on("reply_payload_sending", (event) => {
    flush(event?.sessionKey ?? event?.usageState?.sessionId ?? event?.runId ?? null, event);
  });
}

// Wake + route must exist at register() time: the HTTP listener binds after
// plugin registration, and service start runs too late to attach a new route.
function registerWakeReceiver(api, { bearer, baseUrl, wake, started, consumerId }) {
  const gatedWake = createWakeGuard(wake, {
    settle: (frame) => void postSettle({ baseUrl, ...frame, consumerId, bearer, logger: api.logger }),
  });
  registerReceiver({ api, bearer, wake: gatedWake, started, baseUrl, logger: api.logger });
  return gatedWake;
}

function registerDispatchService(api, { cfg, harness, gatedWake }) {
  if (typeof api.registerService === "function") {
    let dispatch = null;
    api.registerService({
      id: "winch-dispatch",
      start: async () => {
        if (cfg.dispatchEnabled === false) {
          api.logger.info("winch: dispatch disabled by config");
          return;
        }
        dispatch = startDispatch({ cfg, harness, wake: gatedWake, started: inFlight, logger: api.logger });
      },
      stop: async () => {
        dispatch?.close();
        dispatch = null;
      },
    });
  }
  api.logger.info("winch: registered (identity stamp + HTTP dispatch receiver)");
}

export default definePluginEntry({
  id: "winch",
  name: "Winch",
  description: "Stamps _meta.winch onto winch MCP tool calls, accepts HTTP wake webhooks, and reconciles assigned in-progress work after a gateway restart.",
  configSchema: () => ({
    type: "object",
    additionalProperties: true,
    properties: configSchemaProperties,
  }),
  register: (api) => {
    const cfg = api.pluginConfig ?? {}, engaged = new Set(), runs = new Map();
    const harness = cfg.winchHarness ?? process.env.WINCH_HARNESS ?? "openclaw";
    const consumerId = cfg.winchConsumerId ?? process.env.WINCH_CONSUMER_ID ?? `${harness}:${hostname()}`;
    const executorId = cfg.winchExecutorId ?? process.env.WINCH_EXECUTOR_ID ?? null;
    if (registerEventHooks(api, { harness, consumerId, executorId, engaged, runs })) {
      const flush = (session, event) => {
        if (!session || !engaged.has(session)) return;
        reportReplyUsage({
          event,
          runs,
          harness,
          baseUrl: process.env.WINCH_DISPATCH_URL ?? DEFAULT_DISPATCH_URL,
          token: process.env.WINCH_DISPATCH_TOKEN,
          logger: api.logger,
        });
      };
      registerFlushHooks(api, flush);
    }
    const wake = buildWake({ cfg, logger: api.logger });
    let gatedWake = wake;
    if (cfg.dispatchEnabled !== false && typeof api.registerHttpRoute === "function") {
      const bearer = process.env.WINCH_WEBHOOK_BEARER;
      if (bearer) {
        const baseUrl = process.env.WINCH_DISPATCH_URL ?? DEFAULT_DISPATCH_URL;
        gatedWake = registerWakeReceiver(api, { bearer, baseUrl, wake, started: inFlight, consumerId });
      } else api.logger.warn("winch: dispatch needs WINCH_WEBHOOK_BEARER; receiver not registered");
    }
    registerDispatchService(api, { cfg, harness, gatedWake });
  },
});
