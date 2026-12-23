import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fail } from "./runtime.js";

const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENTRY_REL = path.join("bin", "winch-tui.js");
const INSTALL_HINT = "winch: @igorjpimenta/winch-tui is not installed — install the package globally or run from a checkout that has plugins/server/tui/winch";

function resolveByNode() {
  try {
    return createRequire(import.meta.url).resolve(`@igorjpimenta/winch-tui/${ENTRY_REL}`);
  } catch {
    return null;
  }
}

export function resolveTuiEntry({ coreRoot = CORE_ROOT, home = os.homedir() } = {}) {
  const candidates = [
    path.join(coreRoot, "plugins", "server", "tui", "winch", ENTRY_REL),
    path.join(path.dirname(coreRoot), "winch-tui", ENTRY_REL),
    path.join(home, ".winch", "node_modules", "@igorjpimenta", "winch-tui", ENTRY_REL),
    resolveByNode(),
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

function spawnTui({ entry, args, env, spawnImpl }) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(entry, args, { stdio: "inherit", env });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

export async function runTui({ rest = [], spawnImpl = spawn, resolveEntry = resolveTuiEntry, env = process.env } = {}) {
  const entry = resolveEntry();
  if (!entry) fail(INSTALL_HINT, 1);
  let result;
  try {
    result = await spawnTui({ entry, args: rest, env, spawnImpl });
  } catch (err) {
    fail(`winch: failed to launch @igorjpimenta/winch-tui: ${err?.message ?? err}`, 1);
  }
  if (result.signal) process.exitCode = 1;
  else if (result.code) process.exitCode = result.code;
}
