import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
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

export function buildWake({ cfg, logger, placeSession = placeWakeSession }) {
  const candidates = [
    cfg.dispatchOpenclawBin,
    path.resolve(path.dirname(process.argv[1] ?? ""), "..", "openclaw.mjs"),
    "/opt/homebrew/bin/openclaw",
  ].filter(Boolean);
  const entry = candidates.find((c) => { try { return existsSync(c); } catch { return false; } }) ?? candidates[0];
  return async ({ agent, message, sessionKey, cwd = null }) => {
    const key = `agent:${agent}:winch:${sessionKey ?? message}`;
    // Placement is best-effort: the workspace narrows where the turn runs, but
    // losing it must not lose the wake.
    if (cwd) {
      try {
        await placeSession({ agent, key, cwd });
      } catch (error) {
        logger?.warn?.(`winch: wake session not placed in ${cwd}: ${error?.message ?? error}`);
      }
    }
    const tryOnce = () =>
      new Promise((resolve, reject) => {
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
        for (const key of [
          "OPENCLAW_LAUNCHD_LABEL",
          "OPENCLAW_SERVICE_KIND",
          "OPENCLAW_SERVICE_MARKER",
          "OPENCLAW_SERVICE_MANAGED_ENV_KEYS",
          "OPENCLAW_SYSTEMD_UNIT",
          "OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER",
          "OPENCLAW_WINDOWS_TASK_NAME",
        ]) delete env[key];
        const child = spawn(process.execPath, args, {
          detached: true,
          stdio: ["ignore", "ignore", "pipe"],
          ...(cwd ? { cwd } : {}),
          env,
        });
        let stderr = "";
        child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-2000); });
        child.on("error", reject);
        child.on("exit", (code) =>
          code === 0 ? resolve() : reject(new Error(`exit ${code}${stderr ? `: ${stderr.trim().split("\n").slice(-2).join(" | ")}` : ""}`))
        );
        child.unref();
      });
    return (async () => {
      let last;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await tryOnce();
        } catch (e) {
          last = e;
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
      throw last;
    })();
  };
}
