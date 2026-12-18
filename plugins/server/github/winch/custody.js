// custody.js — operator-env first, OS keyring second: where the credential
// encryption key comes from. The env var stays the universal contract for
// headless hosts; on desktop OSes the keyring can generate and hold the key
// so no manual step remains. Refusals name the missing dependency and the
// env-var escape hatch; the key material never appears in a message.
// WINCH_GITHUB_CUSTODY=off turns the keyring path off entirely for callers
// whose env is fully synthetic (tests, strict operators).

import crypto from "node:crypto";
import os from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";
import { parseTokenKey } from "./tokens.js";

export const TOKEN_KEY_ENV = "WINCH_GITHUB_TOKEN_KEY";
const SERVICE = "winch-github";
const ACCOUNT = "token-key";
const DEFAULT_TIMEOUT_MS = 10_000;

function fingerprintOf(key) {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function ok(keyHex, source) {
  return { ok: true, key: Buffer.from(keyHex, "hex"), fingerprint: fingerprintOf(keyHex), reason: null, source, keyHex };
}

function refusal(reason, detail) {
  const hatch = `Set ${TOKEN_KEY_ENV} (32 random bytes as 64 hex characters) to use env custody instead.`;
  return {
    ok: false,
    key: null,
    fingerprint: null,
    reason,
    source: null,
    message: `credential custody: no key source — ${detail} ${hatch}`,
  };
}

// Keyring entries carry the same contract as the env var: 32 bytes as 64
// hex characters or canonical base64. Anything else is not parseable by
// token decryption and must not be overwritten blind.
function keyFromEntry(raw) {
  const parsed = parseTokenKey({ [TOKEN_KEY_ENV]: String(raw ?? "").trim() });
  return parsed.ok ? parsed.key.toString("hex") : null;
}

// The keyring helpers resolve the operator's keychain through $HOME, so a
// scratch HOME (test harness, service sandbox) would hang `security` until
// the call timeout. Keyring children always run with the passwd home.
function operatorEnv() {
  let home = process.env.HOME;
  try {
    home = os.userInfo().homedir;
  } catch {}
  return { ...process.env, HOME: home };
}

function runProcess({ spawnImpl, file, args, input = null, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(file, args, { stdio: ["pipe", "pipe", "pipe"], env: operatorEnv() });
    } catch (err) {
      resolve({ code: 127, stdout: "", stderr: String(err?.message ?? err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch {}
      resolve({ code: null, stdout, stderr: stderr || "timed out" });
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: String(err?.message ?? err) });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin?.on("error", () => {});
    if (input !== null) child.stdin?.end(input);
    else child.stdin?.end();
  });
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

async function keyringWriteMacos({ run, keyHex }) {
  const stored = await run({
    file: "security",
    args: ["add-generic-password", "-U", "-s", SERVICE, "-a", ACCOUNT, "-w", keyHex],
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

function windowsScript({ mode, keyHex = null }) {
  const dir = process.env.WINCH_KEYRING_DIR
    ?? path.join(process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? ".", "AppData", "Roaming"), "winch", "keyring");
  const file = path.join(dir, "token-key.bin");
  if (mode === "read") {
    return [
      "$ErrorActionPreference='Stop'",
      `Add-Type -AssemblyName System.Security`,
      `if (-not (Test-Path '${file}')) { exit 44 }`,
      `$enc = [IO.File]::ReadAllBytes('${file}')`,
      `$clear = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, 'CurrentUser')`,
      `$hexOut = -join ($clear | ForEach-Object { $_.ToString('x2') })`,
      `[Console]::Out.Write($hexOut)`,
    ].join("; ");
  }
  return [
    "$ErrorActionPreference='Stop'",
    `Add-Type -AssemblyName System.Security`,
    `$hex = [Console]::In.ReadToEnd().Trim()`,
    `$bytes = New-Object byte[] ($hex.Length / 2)`,
    `for ($i=0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring($i*2, 2), 16) }`,
    `$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')`,
    `New-Item -ItemType Directory -Force -Path '${dir}' | Out-Null`,
    `[IO.File]::WriteAllBytes('${file}', $enc)`,
  ].join("; ");
}

async function keyringReadWindows({ run }) {
  const res = await run({
    file: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", windowsScript({ mode: "read" })],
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
  });
  if (res.code !== 0) return { stored: false, error: firstLine(res.stderr) || `powershell exited ${res.code}` };
  return { stored: true };
}

function backendFor(platform) {
  if (platform === "darwin") return { read: keyringReadMacos, write: keyringWriteMacos };
  if (platform === "linux") return { read: keyringReadLinux, write: keyringWriteLinux };
  if (platform === "win32") return { read: keyringReadWindows, write: keyringWriteWindows };
  return null;
}

// resolveTokenKey — env custody first (malformed env env stays a refusal; a
// silent keyring fallback would mask the operator's mistake), then the OS
// keyring. `create: false` keeps lookup read-only (diagnose/status never
// invent state); generation happens only on a create-mode miss.
export async function resolveTokenKey({
  env = process.env,
  platform = process.platform,
  spawnImpl = spawn,
  run = null,
  create = true,
} = {}) {
  const runFn = run ?? ((call) => runProcess({ spawnImpl, ...call }));
  const envRaw = env?.[TOKEN_KEY_ENV];
  if (envRaw !== undefined && envRaw !== null && envRaw !== "") {
    const parsed = parseTokenKey(env);
    if (parsed.ok) return { ...ok(parsed.key.toString("hex"), "env"), fingerprint: parsed.fingerprint };
    return {
      ...refusal("token_key_invalid", `${TOKEN_KEY_ENV} is set but not 32 bytes as 64 hex characters.`),
      message: `credential custody: ${TOKEN_KEY_ENV} is set but malformed — expected 32 bytes as 64 hex characters; refusing to fall back to the keyring so a typo cannot be silently masked.`,
    };
  }
  if (env?.WINCH_GITHUB_CUSTODY === "off") {
    return refusal("token_key_missing", `custody is off (${TOKEN_KEY_ENV} not set, WINCH_GITHUB_CUSTODY=off).`);
  }
  const backend = backendFor(platform);
  if (!backend) {
    return refusal("token_key_missing", `${TOKEN_KEY_ENV} is unset and there is no keyring backend for platform "${platform}".`);
  }
  let read;
  try {
    read = await backend.read({ run: runFn });
  } catch (err) {
    return refusal("token_key_missing", `the OS keyring lookup failed: ${firstLine(String(err?.message ?? err))}`);
  }
  if (read.found && read.keyHex) return ok(read.keyHex, `keyring:${read.backend}`);
  if (read.found && !read.keyHex) {
    // An unparsable entry is somebody's real key (corrupt, truncated or a
    // different writer's format): creating over it would destroy the only
    // copy and silently orphan every stored token. Refuse and let the
    // operator clear it or supply the env key.
    return refusal("token_key_invalid", `the ${read.backend} holds a key entry that is not a valid 32-byte hex key; refusing to overwrite it — clear the entry or set ${TOKEN_KEY_ENV}.`);
  }
  if (read.error) {
    return refusal("token_key_missing", `${read.backend} is unavailable — missing dependency or locked store (${read.error}).`);
  }
  if (!create) return refusal("token_key_missing", `${TOKEN_KEY_ENV} is unset and the keyring holds no key yet.`);
  const keyHex = crypto.randomBytes(32).toString("hex");
  let written;
  try {
    written = await backend.write({ run: runFn, keyHex });
  } catch (err) {
    return refusal("token_key_missing", `the OS keyring write failed: ${firstLine(String(err?.message ?? err))}`);
  }
  if (!written.stored) {
    return refusal("token_key_missing", `${read.backend} could not store a new key (${written.error}).`);
  }
  return ok(keyHex, `keyring:create:${read.backend}`);
}

// ensureTokenKey — resolve and inject into the env object every sync
// parseTokenKey caller reads, so a keyring-backed key costs one subprocess
// round per process, not per call. Throw shape matches the plugin's other
// refusals: `plugin disabled: <reason>` plus the custody message.
export async function ensureTokenKey(options = {}) {
  const env = options.env ?? process.env;
  const resolved = await resolveTokenKey({ ...options, env });
  if (!resolved.ok) {
    const err = new Error(`plugin disabled: ${resolved.reason} (${resolved.message})`);
    err.code = "plugin_disabled";
    err.reason = resolved.reason;
    err.custodyMessage = resolved.message;
    throw err;
  }
  if (resolved.source !== "env") env[TOKEN_KEY_ENV] = resolved.keyHex;
  return resolved;
}
