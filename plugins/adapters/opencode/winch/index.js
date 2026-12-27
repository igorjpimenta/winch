import { createWinchHooks } from "./hooks.js";
import { stampWinchEvent } from "./identity.js";
import { startDispatch, DEFAULT_DISPATCH_URL } from "./dispatch.js";
import { carriesItemId, infoFromStepEnded, isFinalAssistant, remember, reportAssistantUsage } from "./usage.js";
import { reportGhInvocation } from "./tool-use.js";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os, { hostname } from "node:os";
import path from "node:path";
import { childResult, settleIn, wakeIn, writeWakeRecord } from "./wake-child.js";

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
    if (process.platform === "win32") {
      // No ps(1) on Windows; PowerShell answers with the full command line.
      return execFileSync(
        "powershell.exe",
        ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`],
        { encoding: "utf8" },
      ).trim();
    }
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

export function createWakeRunner({ logger = console, stateDir = wakeStateDir(), dispatchUrl = null, bearer = null, consumerId = null } = {}) {
  // Detached children lead their own process group; kill the group so a
  // reaped turn's tool and MCP subprocesses go with it.
  const reap = (pid) => {
    try { process.kill(-pid, "SIGKILL"); }
    catch { try { process.kill(pid, "SIGKILL"); } catch {} }
  };
  const recordPath = (ownerPid, childPid) => path.join(stateDir, `wake-${ownerPid}-${childPid}.json`);
  const spawnWake = spawnWakeIn({ stateDir, logger, recordPath });
  // Core owns the wake window: it counts delivered-but-unsettled children and
  // refuses to exceed WINCH_DISPATCH_WAKE_MAX. This map is the fail-safe for
  // the pump/recover race — one live child per key, never a queue.
  const inflight = new Set();
  const settle = settleIn({ dispatchUrl, bearer, consumerId, logger });
  const wake = wakeIn({ spawnWake, inflight, settle });
  const reapOrphans = makeReapOrphans({ stateDir, logger, reap });
  return { wake, reapOrphans };
}

// Detached spawn of a wake child. Curried so the spawn body keeps the exact
// nesting (and env lines) it had inside createWakeRunner.
const spawnWakeIn = ({ stateDir, logger, recordPath }) =>
  ({ agent, message, cwd = null }) =>
    new Promise((resolve, reject) => {
      const bin = process.env.OPENCODE_BIN || "opencode";
      // CreateProcess rejects shebang scripts; node strips them, so the
      // script runs as argv on both platforms.
      const isWindows = process.platform === "win32";
      const isJsBin = /\.(?:mjs|cjs|js)$/i.test(bin);
      const launchFile = isWindows && isJsBin ? process.execPath : bin;
      const args = launchFile === bin
        ? ["run", "--agent", agent, message]
        : [bin, "run", "--agent", agent, message];
      const child = spawn(launchFile, args, {
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        ...(cwd ? { cwd } : {}),
        // A wake child loads the same config and would start its own dispatch
        // listener, registering as another executor; then every wake fans out
        // into more waking agents. Keep dispatch to the root instance only.
        env: { ...process.env, WINCH_DISPATCH_ENABLED: "0" },
      });
      const file = child.pid ? recordPath(process.pid, child.pid) : null;
      writeWakeRecord({ file, stateDir, child, agent, message, logger });
      const forget = () => { try { if (file) unlinkSync(file); } catch {} };
      childResult(child, file, forget, resolve, reject);
      // Unref: an agent run must not hold its caller's event loop open, or a
      // daemon could not shut down while a wake is in flight.
      child.unref();
    });

// Kill wake children whose spawning owner is no longer alive. Called at
// dispatch startup and on a sweep timer; never on close, because a child
// still owned by a live instance is not an orphan.
const makeReapOrphans = ({ stateDir, logger, reap }) =>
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
  };


function consumerIdFor(harness, cfg = {}) {
  return cfg.winchConsumerId ?? process.env.WINCH_CONSUMER_ID ?? `${harness}:${hostname()}`;
}

function start({ cfg = {}, harness, logger }) {
  const executorId = cfg.winchExecutorId ?? process.env.WINCH_EXECUTOR_ID;
  const consumerId = consumerIdFor(harness, cfg);
  const bearer = process.env.WINCH_WEBHOOK_BEARER;
  const dispatchUrl = process.env.WINCH_DISPATCH_URL ?? DEFAULT_DISPATCH_URL;
  const runner = createWakeRunner({ logger, stateDir: cfg.wakeStateDir, dispatchUrl, bearer, consumerId });
  runner.reapOrphans();

  if (!executorId || !bearer) {
    logger?.warn?.("winch: dispatch needs WINCH_EXECUTOR_ID and WINCH_WEBHOOK_BEARER; receiver disabled");
    return null;
  }
  const dispatch = startDispatch({
    baseUrl: dispatchUrl, harness, consumerId, executorId, bearer, wake: runner.wake,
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

// Unconditional: unknown agent blanks the slot, the server refuses
// rather than trusting whatever the model wrote there.
function stampToolCall(event, agent, { cfg, harness, executorId, engaged }) {
  const consumerId = consumerIdFor(harness, cfg);
  if (stampWinchEvent(event, agent, consumerId, executorId) && carriesItemId(event.input)) remember(engaged, event.sessionID);
  reportGhInvocation({
    toolName: event.tool,
    args: event.input,
    harness,
    agent,
    session: event.sessionID ?? null,
    callRef: event.callID ?? event.callId ?? null,
    logger: console,
  });
}

// The step carries no provider/model fields; resolve the model once per
// session from the session itself.
async function sessionModel(ctx, sessionID) {
  try {
    const session = await ctx.session.get({ sessionID });
    return session?.model ?? null;
  } catch { return null; }
}

// SessionContext (the "context" hook event) carries both sessionID and
// the session's agent; session.get() returns a projection without the
// agent, so the request hook is the reliable source.
function rememberContext(event, { agents, ensureDispatch }) {
  if (event?.sessionID && event.agent) agents.set(event.sessionID, event.agent);
  ensureDispatch();
}

// The current host has no message.* events: it validates subscription types and
// silently ignores unknown ones. session.step.ended is the per-step finish
// frame and carries the same tokens/cost snapshot the legacy message.info did,
// minus the model ref — fetched once per session from the session itself.
// Returns { data, info }, with a null info when the step must not be reported.
async function stepUsageInfo(ctx, event, { engaged, reported, models }) {
  if (event?.type !== "session.step.ended") return { info: null };
  const data = event.data ?? {};
  if (!data.sessionID || !engaged.has(data.sessionID)) return { info: null };
  let model = models.get(data.sessionID);
  if (model === undefined) {
    model = await sessionModel(ctx, data.sessionID);
    models.set(data.sessionID, model);
  }
  return { data, info: infoFromStepEnded(data, model) };
}

// One package, two hosts: legacy calls server() and gets the object hooks;
// the current host reads id/setup() and gets the domain hooks. Both stamp the
// same identity pair.
export default {
  id: "winch-opencode",
  async setup(ctx) {
    const cfg = ctx.options ?? {};
    const harness = cfg.winchHarness ?? process.env.WINCH_HARNESS ?? "opencode";
    const executorId = cfg.winchExecutorId ?? process.env.WINCH_EXECUTOR_ID ?? null;
    let dispatch = null; const agents = new Map(), engaged = new Set();
    const ensureDispatch = () => {
      if (dispatch) return;
      if (cfg.dispatchEnabled === false || process.env.WINCH_DISPATCH_ENABLED === "0") return;
      dispatch = start({ cfg, harness, logger: console });
    };
    await ctx.session.hook("context", (event) => rememberContext(event, { agents, ensureDispatch }));
    await ctx.tool.hook("execute.before", (event) => {
      const agent = agents.get(event.sessionID) ?? process.env.WINCH_AGENT ?? null;
      stampToolCall(event, agent, { cfg, harness, executorId, engaged });
    });
    if (typeof ctx.event?.subscribe === "function") {
      const controller = new AbortController(), models = new Map(), reported = new Set();
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ types: ["session.step.ended"], signal: controller.signal })) {
            const { data, info } = await stepUsageInfo(ctx, event, { engaged, reported, models });
            if (!isFinalAssistant(info) || !remember(reported, info.id)) continue;
            const agent = agents.get(data.sessionID) ?? process.env.WINCH_AGENT ?? null;
            reportAssistantUsage({ info, harness, agent, logger: console });
          }
        } catch { /* subscription closed */ }
      })();
      return () => controller.abort();
    }
  },
  async server() {
    const harness = process.env.WINCH_HARNESS ?? "opencode";
    const consumerId = consumerIdFor(harness);
    const executorId = process.env.WINCH_EXECUTOR_ID ?? null;
    const hooks = createWinchHooks({ consumerId, instanceId: executorId, harness, logger: console });
    let dispatch = null;
    const ensureDispatch = () => {
      if (dispatch) return;
      if (process.env.WINCH_DISPATCH_ENABLED === "0") return;
      dispatch = start({ cfg: {}, harness, logger: console });
    };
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
