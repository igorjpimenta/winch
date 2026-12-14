import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// scheduleSessionTurn only commits for bundled plugins; an npm adapter wakes
// by starting a one-shot agent session through the CLI. The gateway's own
// argv[1] is the internal dist entry, which has no `agent` subcommand, so
// resolve the package's CLI shim beside it.
//
// An agent turn ignores the spawned process's cwd: the run cwd is the session
// entry's spawnedCwd, then the agent's configured cwd/workspace. The gateway's
// `agent` RPC takes a cwd but the CLI never sends it, so the session is created
// with the workspace before the turn starts on that same key.
export async function placeWakeSession({ agent, key, cwd }) {
  const { callGatewayFromCli } = await import("openclaw/plugin-sdk/gateway-runtime");
  await callGatewayFromCli("sessions.create", {}, { key, agentId: agent, cwd });
}

export function wakeStateDir(cfg = {}) {
  return cfg.wakeStateDir ?? process.env.WINCH_WAKE_STATE_DIR ?? path.join(os.homedir(), ".openclaw", "state", "winch-wakes");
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

export function buildWake({
  cfg,
  logger,
  placeSession = placeWakeSession,
  stateDir = wakeStateDir(cfg),
  retryAttempts = 3,
  retryDelayMs = 5000,
} = {}) {
  const candidates = [
    cfg?.dispatchOpenclawBin,
    path.resolve(path.dirname(process.argv[1] ?? ""), "..", "openclaw.mjs"),
    "/opt/homebrew/bin/openclaw",
  ].filter(Boolean);
  const entry = candidates.find((c) => { try { return existsSync(c); } catch { return false; } }) ?? candidates[0];
  const recordPath = (ownerPid, childPid) => path.join(stateDir, `wake-${ownerPid}-${childPid}.json`);

  // Detached children lead their own process group; kill the group so a
  // reaped turn's tool and MCP subprocesses go with it.
  const reap = (pid) => {
    try { process.kill(-pid, "SIGKILL"); }
    catch { try { process.kill(pid, "SIGKILL"); } catch {} }
  };

  const spawnOnce = ({ agent, message, sessionKey, cwd }) => {
    const key = `agent:${agent}:winch:${sessionKey ?? message}`;
    return new Promise((resolve, reject) => {
      const args = [
        entry,
        "agent",
        "--agent", agent,
        "--session-key", key,
        "--message", message,
      ];
      // The gateway marks its own env; a child that inherits the
      // service markers exits before doing any work.
      const env = { ...process.env };
      for (const k of [
        "OPENCLAW_LAUNCHD_LABEL",
        "OPENCLAW_SERVICE_KIND",
        "OPENCLAW_SERVICE_MARKER",
        "OPENCLAW_SERVICE_MANAGED_ENV_KEYS",
        "OPENCLAW_SYSTEMD_UNIT",
        "OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER",
        "OPENCLAW_WINDOWS_TASK_NAME",
      ]) delete env[k];
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        ...(cwd ? { cwd } : {}),
        env,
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
      let stderr = "";
      child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-2000); });
      child.on("error", (err) => { forget(); reject(err); });
      child.on("exit", (code) => {
        forget();
        code === 0 ? resolve() : reject(new Error(`exit ${code}${stderr ? `: ${stderr.trim().split("\n").slice(-2).join(" | ")}` : ""}`));
      });
      child.unref();
    });
  };

  const wake = async ({ agent, message, sessionKey, cwd = null }) => {
    // Placement is best-effort: the workspace narrows where the turn runs, but
    // losing it must not lose the wake.
    if (cwd) {
      const key = `agent:${agent}:winch:${sessionKey ?? message}`;
      try {
        await placeSession({ agent, key, cwd });
      } catch (error) {
        logger?.warn?.(`winch: wake session not placed in ${cwd}: ${error?.message ?? error}`);
      }
    }
    const attempts = Math.max(1, Number(retryAttempts) || 1);
    let last;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await spawnOnce({ agent, message, sessionKey, cwd });
      } catch (e) {
        last = e;
        if (attempt < attempts - 1) await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
    throw last;
  };

  // Kill wake children whose spawning owner is no longer alive. Called at
  // plugin startup and on a sweep timer; never on close, because a child
  // still owned by a live instance is not an orphan.
  wake.reapOrphans = function reapOrphans() {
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

  return wake;
}
