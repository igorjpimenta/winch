// lock.js — one lockfile-guarded sidecar per store, with a PID + command
// guard so a recycled PID is never mistaken for the live receiver.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LOCK_NAME = "claude-sidecar.lock";
export const WAKES_DIR_NAME = "claude-wakes";

export function resolveStateDir(env = process.env, home = os.homedir()) {
  const override = typeof env.WINCH_CLAUDE_STATE_DIR === "string" ? env.WINCH_CLAUDE_STATE_DIR.trim() : "";
  return override || path.join(home, ".winch");
}

export function lockPathFor(stateDir) {
  return path.join(stateDir, LOCK_NAME);
}

export function wakesDirFor(stateDir) {
  return path.join(stateDir, WAKES_DIR_NAME);
}

export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function processCommand(pid) {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export function readLock(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function isLiveLock(entry, {
  scriptName = "sidecar.js",
  commandOf = processCommand,
  alive = pidAlive,
} = {}) {
  if (!entry || typeof entry !== "object") return false;
  const pid = Number(entry.pid);
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return false;
  const liveCmd = commandOf(pid);
  const cmd = typeof liveCmd === "string" && liveCmd.trim() !== ""
    ? liveCmd
    : (entry.command || "");
  return typeof cmd === "string" && cmd.includes(scriptName);
}

export function writeLockExclusive(lockPath, data) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    fs.writeFileSync(lockPath, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") return false;
    throw err;
  }
}

export function writeLockAtomic(lockPath, data) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tmp = `${lockPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, lockPath);
}

export function removeLockIfOwned(lockPath, pid) {
  const entry = readLock(lockPath);
  if (!entry || Number(entry.pid) !== Number(pid)) return false;
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

export function acquireLock(lockPath, data, {
  scriptName = "sidecar.js",
  commandOf = processCommand,
  alive = pidAlive,
} = {}) {
  const held = { ...data, pid: process.pid };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (writeLockExclusive(lockPath, held)) {
      return {
        acquired: true,
        release: () => removeLockIfOwned(lockPath, process.pid),
      };
    }
    const existing = readLock(lockPath);
    if (existing && isLiveLock(existing, { scriptName, commandOf, alive })) {
      return { acquired: false, existing };
    }
    try { fs.unlinkSync(lockPath); } catch { /* another starter won the unlink */ }
  }
  const existing = readLock(lockPath);
  return { acquired: false, existing };
}
