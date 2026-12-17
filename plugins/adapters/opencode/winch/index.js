import { createWinchHooks } from "./hooks.js";
import { isWinchTool, stampWinchEvent } from "./identity.js";
import { startDispatch, DEFAULT_DISPATCH_URL } from "./dispatch.js";
import { armsUsage, infoFromStepEnded, isFinalAssistant, remember, reportAssistantUsage } from "./usage.js";
import { buildWakeArgs, buildWakeEnv, isInvalidSessionSignal, rebindWakeAlias } from "./resume.js";
import { attachLegacyOpenCodeHitl, attachOpenCodeHitl } from "./hitl.js";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os, { hostname } from "node:os";
import path from "node:path";

// A wake child is orphaned only when the process that spawned it is gone. A
// child whose owner is still running is doing real work, so it must not be
// reaped. The sweep therefore kills nothing except leftovers from a dead owner.
const SWEEP_MS = 60 * 1000;

function wakeStateDir() {
  return path.join(os.homedir(), ".opencode", "state", "winch-wakes");
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === "EPERM"; }
}

function processCommand(pid) {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

export function createWakeRunner({ logger = console, stateDir = wakeStateDir(), dispatchUrl = null, token = null, consumerId = null, harness = null } = {}) {
  // Detached children lead their own process group; kill the group so a
  // reaped turn's tool and MCP subprocesses go with it.
  const reap = (pid) => {
    try { process.kill(-pid, "SIGKILL"); }
    catch { try { process.kill(pid, "SIGKILL"); } catch {} }
  };

  const recordPath = (ownerPid, childPid) => path.join(stateDir, `wake-${ownerPid}-${childPid}.json`);

  const spawnWake = ({ agent, message, sessionId = null, frame = {}, cwd = null }) =>
    new Promise((resolve, reject) => {
      const bin = process.env.OPENCODE_BIN || "opencode";
      const child = spawn(bin, buildWakeArgs({ agent, message, sessionId }), {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        ...(cwd ? { cwd } : {}),
        // A wake child loads the same config and would start its own dispatch
        // listener, registering as another executor; then every wake fans out
        // into more waking agents. Keep dispatch to the root instance only.
        env: buildWakeEnv({ frame: { ...frame, agent }, harness }),
      });
      const file = child.pid ? recordPath(process.pid, child.pid) : null;
      if (file) {
        try {
          mkdirSync(stateDir, { recursive: true });
          writeFileSync(file, JSON.stringify({ pid: child.pid, ownerPid: process.pid, agent, message }));
        } catch (err) {
          logger?.warn?.(`winch: wake record not written: ${err?.message ?? err}`);
        }
      }
      const forget = () => { try { if (file) unlinkSync(file); } catch {} };
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => { stdout = (stdout + d.toString()).slice(-4000); });
      child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
      child.on("error", (err) => { forget(); reject(err); });
      child.on("exit", (code) => {
        forget();
        resolve({ code: code ?? 1, stdout, stderr });
      });
      // Unref: an agent run must not hold its caller's event loop open, or a
      // daemon could not shut down while a wake is in flight. A caller that
      // awaits wake() must therefore keep its own handle alive — the exit
      // event will not dispatch on an otherwise empty loop.
      child.unref();
    });

  // Core owns the wake window: it counts delivered-but-unsettled children and
  // refuses to exceed WINCH_DISPATCH_WAKE_MAX. This map is the fail-safe for
  // the pump/recover race — one live child per key, never a queue.
  const inflight = new Set();

  const settleUrl = dispatchUrl ? `${String(dispatchUrl).replace(/\/+$/, "")}/dispatch/notify` : null;

  // The window frees only when the child reports its exit.
  const settle = ({ admissionId = null, itemId = null, attemptId = null, attemptNo = null } = {}) => {
    if (!settleUrl || (!admissionId && !itemId)) return;
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    void fetch(settleUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "settle", admissionId, itemId, attemptId, attemptNo, consumerId }),
      signal: AbortSignal.timeout(3000),
    })
      .then((res) => {
        if (!res?.ok) logger?.warn?.(`winch: settle ${admissionId ?? itemId} returned ${res?.status}`);
        return res;
      })
      .catch((err) => logger?.warn?.(`winch: settle ${admissionId ?? itemId} failed: ${err?.message ?? err}`));
  };

  const wake = (frame = {}) => {
    const { agent, message, key = null, admissionId = null, itemId = null, attemptId = null, attemptNo = null, cwd = null } = frame;
    if (key && inflight.has(key)) return Promise.resolve({ deduped: true });
    if (key) inflight.add(key);
    const run = (async () => {
      try {
        const resumeId = frame.kind === "resume" && frame.externalSessionId
          ? frame.externalSessionId
          : null;
        let outcome = await spawnWake({ agent, message, sessionId: resumeId, frame, cwd });
        let fellBack = false;
        if (resumeId && isInvalidSessionSignal(outcome.stderr, outcome.stdout)) {
          fellBack = true;
          logger?.warn?.(`winch: resume ${itemId ?? ""} cannot load ${resumeId}; starting a fresh session`);
          outcome = await spawnWake({ agent, message, sessionId: null, frame, cwd });
        }
        if (outcome.code !== 0) {
          throw new Error(`exit ${outcome.code}${outcome.stderr ? `: ${outcome.stderr.trim().split("\n").slice(-2).join(" | ")}` : ""}`);
        }
        return { code: outcome.code, fellBack };
      } finally {
        if (key) inflight.delete(key);
        settle({ admissionId, itemId, attemptId, attemptNo });
      }
    })();
    return run;
  };

  // Kill wake children whose spawning owner is no longer alive. Called at
  // dispatch startup and on a sweep timer; never on close, because a child
  // still owned by a live instance is not an orphan.
  function reapOrphans() {
    let names = [];
    try { names = readdirSync(stateDir); } catch { return 0; }
    let killed = 0;
    for (const name of names) {
      if (!name.startsWith("wake-") || !name.endsWith(".json")) continue;
      const file = path.join(stateDir, name);
      let entry;
      try { entry = JSON.parse(readFileSync(file, "utf8")); }
      catch { try { unlinkSync(file); } catch {} continue; }
      if (!entry?.pid || !entry?.ownerPid) { try { unlinkSync(file); } catch {} continue; }
      if (pidAlive(entry.ownerPid)) continue; // owner alive: not an orphan
      if (pidAlive(entry.pid)) {
        // Guard PID reuse: only kill a process still running this wake's
        // command, never whatever now occupies the recycled pid.
        const cmd = processCommand(entry.pid);
        if (cmd.includes("--agent") && entry.message && cmd.includes(entry.message)) {
          reap(entry.pid);
          killed += 1;
        }
      }
      try { unlinkSync(file); } catch {}
    }
    if (killed) logger?.warn?.(`winch: reaped ${killed} orphaned wake(s)`);
    return killed;
  }

  return { wake, reapOrphans };
}

function consumerIdFor(harness, cfg = {}) {
  return cfg.winchConsumerId ?? process.env.WINCH_CONSUMER_ID ?? `${harness}:${hostname()}`;
}

function start({ cfg = {}, harness, logger }) {
  const executorId = cfg.winchExecutorId ?? process.env.WINCH_EXECUTOR_ID;
  const consumerId = consumerIdFor(harness, cfg);
  const bearer = process.env.WINCH_WEBHOOK_BEARER;
  const dispatchUrl = process.env.WINCH_DISPATCH_URL ?? DEFAULT_DISPATCH_URL;
  const token = process.env.WINCH_DISPATCH_TOKEN ?? null;
  const runner = createWakeRunner({ logger, stateDir: cfg.wakeStateDir, dispatchUrl, token, consumerId, harness });
  runner.reapOrphans();

  if (!executorId || !bearer) {
    logger?.warn?.("winch: dispatch needs WINCH_EXECUTOR_ID and WINCH_WEBHOOK_BEARER; receiver disabled");
    return null;
  }
  const dispatch = startDispatch({
    baseUrl: dispatchUrl,
    harness,
    consumerId,
    executorId,
    bearer,
    wake: runner.wake,
    port: Number(cfg.dispatchPort ?? process.env.WINCH_DISPATCH_PORT ?? 0),
    reconcileMs: Number(cfg.dispatchReconcileMs ?? process.env.WINCH_DISPATCH_RECONCILE_MS ?? 30000),
    logger,
  });
  dispatch.ready.catch((err) => logger?.warn?.(`winch: dispatch listener failed: ${err?.message ?? err}`));

  const sweep = setInterval(() => runner.reapOrphans(), Number(cfg.wakeSweepMs ?? SWEEP_MS));
  sweep.unref?.();
  const close = dispatch.close.bind(dispatch);
  dispatch.close = async () => { clearInterval(sweep); await close(); };
  dispatch.reapOrphans = runner.reapOrphans;
  return dispatch;
}

// One package, two hosts: legacy calls server() and gets the object hooks;
// the current host reads id/setup() and gets the domain hooks. Both stamp the
// same identity pair.
export default {
  id: "winch-opencode",
  async setup(ctx) {
    // SessionContext (the "context" hook event) carries both sessionID and
    // the session's agent; session.get() returns a projection without the
    // agent, so the request hook is the reliable source.
    const cfg = ctx.options ?? {};
    const harness = cfg.winchHarness ?? process.env.WINCH_HARNESS ?? "opencode";
    const consumerId = consumerIdFor(harness, cfg);
    const executorId = cfg.winchExecutorId ?? process.env.WINCH_EXECUTOR_ID ?? null;
    const agents = new Map();
    const reported = new Set();
    const engaged = new Set();
    const rebound = new Set();
    let dispatch = null;
    const ensureDispatch = () => {
      if (dispatch) return;
      if (cfg.dispatchEnabled === false || process.env.WINCH_DISPATCH_ENABLED === "0") return;
      dispatch = start({ cfg, harness, logger: console });
    };
    ensureDispatch();
    const rebind = ({ sessionID, agent }) => (process.env.WINCH_WAKE_SESSION_ID
      ? rebindWakeAlias({ sessionID, agent, harness, logger: console, seen: rebound })
      : null);
    await ctx.session.hook("context", async (event) => {
      if (event?.sessionID && event.agent) agents.set(event.sessionID, event.agent);
      const pending = rebind({ sessionID: event?.sessionID, agent: event?.agent ?? process.env.WINCH_AGENT ?? null });
      if (pending) await pending;
      ensureDispatch();
    });
    await ctx.tool.hook("execute.before", async (event) => {
      const toolName = event?.tool;
      try {
        const agent = agents.get(event.sessionID) ?? process.env.WINCH_AGENT ?? null;
        const pending = rebind({ sessionID: event.sessionID, agent });
        if (pending) await pending;
        // Unconditional: unknown agent blanks the slot, the server refuses
        // rather than trusting whatever the model wrote there.
        if (stampWinchEvent(event, agent, consumerId, executorId) && armsUsage(event.tool, event.input)) remember(engaged, event.sessionID);
      } catch (err) {
        console.warn(`winch: identity guard failed: ${err?.message ?? err}`);
        if (isWinchTool(toolName)) throw new Error("winch: identity guard failed; winch tool call refused");
      }
    });
    const hitl = await attachOpenCodeHitl({
      ctx,
      cfg,
      harness,
      consumerId,
      agents,
      env: process.env,
      logger: console,
    });
    let disposeEvents = null;
    if (typeof ctx.event?.subscribe === "function") {
      const controller = new AbortController();
      // The current host has no message.* events: it validates subscription types and
      // silently ignores unknown ones. session.step.ended is the per-step
      // finish frame and carries the same tokens/cost snapshot the legacy
      // message.info did, minus the model ref — fetched once per session.
      const models = new Map();
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["session.step.ended", "form.created", "form.replied", "form.cancelled"],
            signal: controller.signal,
          })) {
            if (event?.type === "form.created") {
              hitl?.onFormCreated?.(event.data?.form);
              continue;
            }
            if (event?.type === "form.replied" || event?.type === "form.cancelled") {
              hitl?.onFormSettled?.(event.data);
              continue;
            }
            if (event?.type !== "session.step.ended") continue;
            const data = event.data ?? {};
            if (!data.sessionID || !engaged.has(data.sessionID)) continue;
            let model = models.get(data.sessionID);
            if (model === undefined) {
              try {
                const session = await ctx.session.get({ sessionID: data.sessionID });
                model = session?.model ?? null;
              } catch { model = null; }
              models.set(data.sessionID, model);
            }
            const info = infoFromStepEnded(data, model);
            if (!isFinalAssistant(info) || !remember(reported, info.id)) continue;
            const agent = agents.get(data.sessionID) ?? process.env.WINCH_AGENT ?? null;
            reportAssistantUsage({ info, harness, agent, logger: console });
          }
        } catch { /* subscription closed */ }
      })();
      disposeEvents = () => controller.abort();
    } else if (hitl) {
      console.warn("winch: event subscription unavailable; OpenCode poll forms cannot be bridged");
    }
    if (disposeEvents || hitl || dispatch) {
      return () => {
        disposeEvents?.();
        hitl?.dispose?.();
        if (dispatch) {
          const closing = dispatch.close();
          if (closing?.catch) void closing.catch(() => {});
        }
      };
    }
  },
  async server() {
    const harness = process.env.WINCH_HARNESS ?? "opencode";
    const consumerId = consumerIdFor(harness);
    const executorId = process.env.WINCH_EXECUTOR_ID ?? null;
    const rebound = new Set();
    const rebind = ({ sessionID, agent }) => (process.env.WINCH_WAKE_SESSION_ID
      ? rebindWakeAlias({ sessionID, agent, harness, logger: console, seen: rebound })
      : null);
    const hooks = createWinchHooks({ consumerId, instanceId: executorId, harness, logger: console, rebind });
    let dispatch = null;
    const ensureDispatch = () => {
      if (dispatch) return;
      if (process.env.WINCH_DISPATCH_ENABLED === "0") return;
      dispatch = start({ cfg: {}, harness, logger: console });
    };
    ensureDispatch();
    const legacyHitl = attachLegacyOpenCodeHitl({
      hooks,
      cfg: {},
      harness,
      consumerId,
      env: process.env,
      logger: console,
    });
    if (legacyHitl || dispatch) {
      hooks.dispose = () => {
        legacyHitl?.dispose?.();
        if (dispatch) {
          const closing = dispatch.close();
          if (closing?.catch) void closing.catch(() => {});
        }
      };
    }
    const origMessage = hooks["chat.message"];
    hooks["chat.message"] = async (input) => {
      if (typeof origMessage === "function") await origMessage(input);
      ensureDispatch();
    };
    const origParams = hooks["chat.params"];
    hooks["chat.params"] = async (input) => {
      if (typeof origParams === "function") await origParams(input);
      ensureDispatch();
    };
    return hooks;
  },
};
