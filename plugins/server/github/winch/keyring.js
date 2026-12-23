// keyring.js — OS keyring custody backends: macOS security, Linux
// secret-tool and Windows DPAPI. Key material travels on stdin or in the
// child environment, never in argv or shell text.

import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseTokenKey } from "./tokens.js";

export const TOKEN_KEY_ENV = "WINCH_GITHUB_TOKEN_KEY";
const SERVICE = "winch-github";
const ACCOUNT = "token-key";
const DEFAULT_TIMEOUT_MS = 10_000;

function keyFromEntry(raw) {
  const parsed = parseTokenKey({ [TOKEN_KEY_ENV]: String(raw ?? "").trim() });
  return parsed.ok ? parsed.key.toString("hex") : null;
}

// A scratch HOME hangs `security` until timeout: keyring children run
// with the passwd home.
function operatorEnv() {
  let home = process.env.HOME;
  try {
    home = os.userInfo().homedir;
  } catch {}
  return { ...process.env, HOME: home };
}

function collectProcess(child, { timeoutMs, input }) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish({ code: null, stdout, stderr: stderr || "timed out" });
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => finish({ code: 127, stdout, stderr: String(err?.message ?? err) }));
    child.on("close", (code) => finish({ code, stdout, stderr }));
    child.stdin?.on("error", () => {});
    if (input !== null) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

export function runProcess({ spawnImpl = spawn, file, args, input = null, timeoutMs = DEFAULT_TIMEOUT_MS, env = {} }) {
  let child;
  try {
    child = spawnImpl(file, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...operatorEnv(), ...env } });
  } catch (err) {
    return Promise.resolve({ code: 127, stdout: "", stderr: String(err?.message ?? err) });
  }
  return collectProcess(child, { timeoutMs, input });
}

function firstLine(text) {
  return String(text ?? "").trim().split("\n")[0]?.slice(0, 200) ?? "";
}

async function keyringReadMacos({ run }) {
  const found = await run({
    file: "security",
    args: ["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"],
  });
  if (found.code === 0) return { found: true, keyHex: keyFromEntry(found.stdout), backend: "macOS Keychain (security)" };
  if (found.code === 44) return { found: false, backend: "macOS Keychain (security)" };
  return {
    found: false,
    error: found.code === null || /SecKeychain|locked|User interaction/i.test(found.stderr)
      ? "the login keychain is locked or unreachable — unlock it, or run from an unlocked session"
      : firstLine(found.stderr),
    backend: "macOS Keychain (security)",
  };
}

// `security` has no stdin-password mode for a single command, but interactive
// mode (`-i`) parses commands from stdin, keeping the key out of argv.
async function keyringWriteMacos({ run, keyHex }) {
  const stored = await run({
    file: "security",
    args: ["-i"],
    input: `add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -w ${keyHex}\n`,
  });
  if (stored.code !== 0) {
    return { stored: false, error: firstLine(stored.stderr) || `security exited ${stored.code}` };
  }
  return { stored: true };
}

async function keyringReadLinux({ run }) {
  const probe = await run({ file: "which", args: ["secret-tool"] });
  if (probe.code !== 0 || !probe.stdout.trim()) {
    return {
      found: false,
      error: "secret-tool is not installed (package libsecret-tools on Debian/Ubuntu, libsecret on Fedora/Arch)",
      backend: "Linux Secret Service (secret-tool)",
    };
  }
  const found = await run({ file: "secret-tool", args: ["lookup", "service", SERVICE], input: null });
  if (found.code === 0 && found.stdout.trim()) {
    return { found: true, keyHex: keyFromEntry(found.stdout), backend: "Linux Secret Service (secret-tool)" };
  }
  if (/autolaunch|D-Bus|No such|not available|cannot open/i.test(found.stderr + found.stdout)) {
    return {
      found: false,
      error: "no running keyring daemon answered (a desktop session with gnome-keyring or KWallet must own the D-Bus session)",
      backend: "Linux Secret Service (secret-tool)",
    };
  }
  if (found.code !== 0 && found.stdout.trim() === "" && !found.stderr.trim()) return { found: false, backend: "Linux Secret Service (secret-tool)" };
  return {
    found: false,
    error: firstLine(found.stderr) || `secret-tool exited ${found.code}`,
    backend: "Linux Secret Service (secret-tool)",
  };
}

async function keyringWriteLinux({ run, keyHex }) {
  const stored = await run({
    file: "secret-tool",
    args: ["store", "--label=winch-github credential key", "service", SERVICE],
    input: `${keyHex}\n`,
  });
  if (stored.code !== 0) return { stored: false, error: firstLine(stored.stderr) || `secret-tool exited ${stored.code}` };
  return { stored: true };
}

// Paths travel in the child environment so no operator-controlled character
// can terminate the PowerShell string literal or alter the script.
const WINDOWS_KEYRING_DIR_ENV = "WINCH_CUSTODY_KEYRING_DIR";
const WINDOWS_KEYRING_FILE_ENV = "WINCH_CUSTODY_KEYRING_FILE";

function windowsKeyringEnv() {
  const dir = process.env.WINCH_KEYRING_DIR
    ?? path.join(process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? ".", "AppData", "Roaming"), "winch", "keyring");
  return {
    [WINDOWS_KEYRING_DIR_ENV]: dir,
    [WINDOWS_KEYRING_FILE_ENV]: path.join(dir, "token-key.bin"),
  };
}

function windowsScript({ mode }) {
  if (mode === "read") {
    return [
      "$ErrorActionPreference='Stop'",
      `Add-Type -AssemblyName System.Security`,
      `$file = $env:${WINDOWS_KEYRING_FILE_ENV}`,
      `if (-not (Test-Path -LiteralPath $file)) { exit 44 }`,
      `$enc = [IO.File]::ReadAllBytes($file)`,
      `$clear = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, 'CurrentUser')`,
      `$hexOut = -join ($clear | ForEach-Object { $_.ToString('x2') })`,
      `[Console]::Out.Write($hexOut)`,
    ].join("; ");
  }
  return [
    "$ErrorActionPreference='Stop'",
    `Add-Type -AssemblyName System.Security`,
    `$dir = $env:${WINDOWS_KEYRING_DIR_ENV}`,
    `$file = $env:${WINDOWS_KEYRING_FILE_ENV}`,
    `$hex = [Console]::In.ReadToEnd().Trim()`,
    `$bytes = New-Object byte[] ($hex.Length / 2)`,
    `for ($i=0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring($i*2, 2), 16) }`,
    `$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')`,
    `New-Item -ItemType Directory -Force -Path $dir | Out-Null`,
    `[IO.File]::WriteAllBytes($file, $enc)`,
  ].join("; ");
}

async function keyringReadWindows({ run }) {
  const res = await run({
    file: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", windowsScript({ mode: "read" })],
    env: windowsKeyringEnv(),
  });
  if (res.code === 0) return { found: true, keyHex: keyFromEntry(res.stdout), backend: "Windows DPAPI (Credential custody)" };
  if (res.code === 44) return { found: false, backend: "Windows DPAPI (Credential custody)" };
  return {
    found: false,
    error: /not recognized|not found/i.test(res.stderr)
      ? "powershell.exe is not on PATH"
      : firstLine(res.stderr) || `powershell exited ${res.code}`,
    backend: "Windows DPAPI (Credential custody)",
  };
}

async function keyringWriteWindows({ run, keyHex }) {
  const res = await run({
    file: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", windowsScript({ mode: "write" })],
    input: keyHex,
    env: windowsKeyringEnv(),
  });
  if (res.code !== 0) return { stored: false, error: firstLine(res.stderr) || `powershell exited ${res.code}` };
  return { stored: true };
}

export function backendFor(platform) {
  if (platform === "darwin") return { read: keyringReadMacos, write: keyringWriteMacos };
  if (platform === "linux") return { read: keyringReadLinux, write: keyringWriteLinux };
  if (platform === "win32") return { read: keyringReadWindows, write: keyringWriteWindows };
  return null;
}
