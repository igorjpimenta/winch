import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { buildWinchMeta, isWinchTool } from "./meta.js";
import { createWakeGuard, postSettle, registerReceiver, startDispatch, DEFAULT_DISPATCH_URL } from "./dispatch.js";
import { accumulateUsage, armsUsage, llmOutputUsage, remember, reportReplyUsage } from "./usage.js";
import { buildWake, defaultWakeStateDir, reapOrphans } from "./wake.js";
import { createOpenClawHitl } from "./hitl.js";
import { hostname } from "node:os";

// One process, several plugin instances: they reconcile the same core, so the
// dedupe table is shared or every instance spawns its own child per attempt.
const inFlight = new Map();

// Mechanics: before_tool_call runs before MCP dispatch, and this hook returns
// a full replacement of event.params with _meta.winch set unconditionally on
// every winch tool call. A call without a resolvable session/agent returns
// undefined and is refused by the server; the model cannot supply identity.
export default definePluginEntry({
  id: "winch",
  name: "Winch",
  description: "Stamps _meta.winch onto winch MCP tool calls, accepts HTTP wake webhooks, and reconciles assigned in-progress work after a gateway restart.",
  configSchema: () => ({
    type: "object",
    additionalProperties: true,
    properties: {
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
      hitlTools: {
        type: "array",
        items: { type: "string" },
        description: "Wake-child tool names (exact or * glob) gated through winch permissions; native ask_user and winch tools are never gated.",
      },
      hitlTimeoutMs: {
        type: "integer",
        description: "How long before_tool_call waits for a winch decision (ms, max 2147000000; OpenClaw hooks.timeoutMs policy overrides it and caps at 600000).",
      },
      hitlEnabled: {
        type: "boolean",
        description: "Gate hitlTools through winch permissions for wake children. Default true.",
      },
      wakeStateDir: {
        type: "string",
        description: "Directory for orphan wake pid records. Default: WINCH_OPENCLAW_WAKE_STATE_DIR or ~/.openclaw/state/winch-wakes.",
      },
      wakeSweepMs: {
        type: "integer",
        description: "Orphan wake sweep interval in milliseconds. Default: 60000; 0 disables the periodic sweep.",
      },
    },
  }),
  register: (api) => {
    const cfg = api.pluginConfig ?? {};
    const harness = cfg.winchHarness ?? process.env.WINCH_HARNESS ?? "openclaw";
    const consumerId = cfg.winchConsumerId ?? process.env.WINCH_CONSUMER_ID ?? `${harness}:${hostname()}`;
    const executorId = cfg.winchExecutorId ?? process.env.WINCH_EXECUTOR_ID ?? null;
    const hitl = createOpenClawHitl({ cfg, harness, consumerId, logger: api.logger });
    // Only sessions that have made a winch call are bound to an item, so only
    // those carry usage the server can attribute.
    const engaged = new Set();
    // Per-run token sums from llm_output; flushed at agent_end (once per run)
    // and on reply_payload_sending as a fallback, gated on engagement.
    const runs = new Map();
    if (typeof api.on === "function") {
      api.on("before_tool_call", (event, ctx) => {
        const toolName = event?.toolName ?? ctx?.toolName;
        try {
          const stamp = buildWinchMeta(event, ctx, harness, consumerId, executorId);
          if (stamp && armsUsage(toolName, stamp.params)) remember(engaged, stamp.params._meta.winch.session);
          return stamp;
        } catch (err) {
          api.logger?.warn?.(`winch: identity guard failed: ${err?.message ?? err}`);
          if (isWinchTool(toolName)) {
            return { block: true, blockReason: "winch: identity guard failed; winch tool call refused" };
          }
          return undefined;
        }
      });
      if (hitl.enabled) {
        api.on("before_tool_call", (event, ctx) => hitl.gateToolCall(event, ctx), { timeoutMs: hitl.timeoutMs });
      }
      api.on("llm_output", (event, ctx) => {
        const snap = llmOutputUsage(event, ctx);
        if (snap) accumulateUsage(runs, snap);
      });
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
      api.on("agent_end", (event, ctx) => {
        flush(ctx?.sessionKey ?? event?.sessionKey ?? null, { runId: event?.runId ?? ctx?.runId ?? null });
      });
      // Fires on agent-command replies too, but without usageState there; kept
      // as the inbound-path fallback where the host does attach a snapshot.
      // The hook returns nothing so the payload is delivered unchanged.
      api.on("reply_payload_sending", (event) => {
        flush(event?.sessionKey ?? event?.usageState?.sessionId ?? event?.runId ?? null, event);
      });
    } else {
      api.logger.warn("winch: api.on unavailable; identity and usage hooks not registered");
    }

    // Wake + route must exist at register() time: the HTTP listener binds
    // after plugin registration, and service start runs too late to attach
    // a new route. The service below only owns the reconcile loop. The guard
    // dedupes receiver-vs-recover wakes and settles each admission on exit;
    // both paths share it (plus `started`) so the pump/recover race sees one
    // live child per admission.
    const started = inFlight;
    const stateDir = cfg.wakeStateDir ?? defaultWakeStateDir(process.env);
    const wake = buildWake({ cfg, harness, logger: api.logger, stateDir });
    let gatedWake = wake;
    if (cfg.dispatchEnabled !== false) {
      const bearer = process.env.WINCH_WEBHOOK_BEARER;
      if (bearer) {
        const baseUrl = process.env.WINCH_DISPATCH_URL ?? DEFAULT_DISPATCH_URL;
        gatedWake = createWakeGuard(wake, {
          settle: (frame) => void postSettle({
            baseUrl,
            ...frame,
            consumerId,
            token: process.env.WINCH_DISPATCH_TOKEN ?? null,
            logger: api.logger,
          }),
        });
        if (typeof api.registerHttpRoute === "function") {
          registerReceiver({ api, bearer, wake: gatedWake, started, baseUrl, logger: api.logger });
        }
      } else {
        api.logger.warn("winch: dispatch needs WINCH_WEBHOOK_BEARER; receiver not registered");
      }
    }

    let dispatch = null;
    let orphanTimer = null;
    if (typeof api.registerService === "function") {
      api.registerService({
        id: "winch-dispatch",
        start: async () => {
          if (cfg.dispatchEnabled === false) {
            api.logger.info("winch: dispatch disabled by config");
            return;
          }
          dispatch = startDispatch({
            cfg,
            harness,
            wake: gatedWake,
            started,
            logger: api.logger,
            gatewayPort: api.config?.gateway?.port ?? null,
          });
          reapOrphans({ stateDir, logger: api.logger });
          const sweepMs = Number(cfg.wakeSweepMs ?? 60000);
          if (sweepMs > 0) {
            orphanTimer = setInterval(() => reapOrphans({ stateDir, logger: api.logger }), sweepMs);
            orphanTimer.unref?.();
          }
        },
        stop: async () => {
          dispatch?.close();
          dispatch = null;
          if (orphanTimer) clearInterval(orphanTimer);
          orphanTimer = null;
        },
      });
    }
    api.logger.info("winch: registered (identity stamp + HTTP dispatch receiver)");
  },
});
