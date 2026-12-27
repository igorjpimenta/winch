// Exercises the real OS keyring backends behind custody.js: true-miss create,
// read-back persistence, no-clobber, env precedence, refusal paths. Run by
// the ci.yml custody-backends leg; locally:
//
//   node scripts/custody-selftest.mjs          (uses the real platform store)
//   dbus-run-session -- bash -c '…unlock gnome-keyring…; node scripts/custody-selftest.mjs'
//
// No credentials involved: the key is random bytes; cleanup removes it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureTokenKey, resolveTokenKey, TOKEN_KEY_ENV } from "../plugins/server/github/winch/custody.js";

const results = [];
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { results.push({ name, ok: true }); })
    .catch((err) => { results.push({ name, ok: false, err }); });
}

function keyHex(byte) {
  return Buffer.alloc(32, byte).toString("hex");
}

function cleanupCreatedEntry() {
  if (process.platform === "darwin") {
    execFileSync("security", ["delete-generic-password", "-s", "winch-github", "-a", "token-key"], { stdio: "ignore" });
  } else if (process.platform === "linux") {
    execFileSync("secret-tool", ["clear", "service", "winch-github"], { stdio: "ignore" });
  } else if (process.platform === "win32") {
    // WINCH_KEYRING_DIR points at the scratch dir; removing the file removes
    // the DPAPI-protected entry.
    rmSync(path.join(process.env.WINCH_KEYRING_DIR, "token-key.bin"), { force: true });
  }
}

// Windows: keep the DPAPI blob out of the operator's real profile; the
// other backends are session-local on CI and deleted below regardless.
function setupWin32Scratch() {
  if (process.platform === "win32") {
    process.env.WINCH_KEYRING_DIR = mkdtempSync(path.join(tmpdir(), "winch-custody-"));
  }
}

async function checkReadonlyMiss(freshEnv) {
  // True miss on the read-only path (status/diagnose never create state).
  await check("read-only miss refuses token_key_missing", async () => {
    const miss = await resolveTokenKey({ env: freshEnv(), create: false });
    assert.equal(miss.ok, false);
    assert.equal(miss.reason, "token_key_missing");
    assert.match(miss.message, /no key source/);
  });
}

async function checkCreateOnMiss(freshEnv) {
  // Real backend: create on a true miss.
  let created;
  await check("create on true miss uses the platform keyring", async () => {
    created = await ensureTokenKey({ env: freshEnv() });
    assert.equal(created.ok, true);
    assert.match(created.source, /^keyring:create:/);
    assert.match(created.fingerprint, /^[0-9a-f]{16}$/);
  });
  return created;
}

// Expose what the backend actually returned: the DPAPI read may hold
// bytes the hex parser rejects, and the refusal alone does not show
// the raw content shape.
function windowsReadDiag(back) {
  const file = path.join(process.env.WINCH_KEYRING_DIR, "token-key.bin");
  let diag;
  try {
    diag = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Add-Type -AssemblyName System.Security; $file = $env:WINCH_SELFTEST_KEYRING_FILE; if (-not (Test-Path -LiteralPath $file)) { 'MISS' } else { $b=[IO.File]::ReadAllBytes($file); 'bytes=' + $b.Length; try { $c=[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')); 'len=' + $c.Length + ' head=' + $c.Substring(0,8) } catch { 'UNPROTECT-ERR: ' + $_.Exception.Message } }"], { encoding: "utf8", env: { ...process.env, WINCH_SELFTEST_KEYRING_FILE: file } });
  } catch (err) { diag = String(err?.stdout ?? err); }
  console.log("windows read diag:", JSON.stringify(diag).slice(0, 400), "| resolve result:", JSON.stringify({ ok: back.ok, reason: back.reason, message: back.message }));
}

async function checkReadBack(freshEnv, created) {
  await check("read-back resolves the persisted key", async () => {
    const back = await resolveTokenKey({ env: freshEnv(), create: false });
    if (!back.ok && process.platform === "win32") windowsReadDiag(back);
    assert.equal(back.ok, true, `read-back failed: ${back.message}`);
    assert.match(back.source, /^keyring:/);
    assert.equal(back.fingerprint, created.fingerprint);
  });
}

async function checkNoClobber(freshEnv, created) {
  await check("ensure again does not clobber the existing key", async () => {
    const again = await ensureTokenKey({ env: freshEnv() });
    assert.equal(again.fingerprint, created.fingerprint);
    assert.match(again.source, /^keyring:/);
  });
}

async function checkEnvWins() {
  await check("a valid env key wins over the keyring", async () => {
    const envWin = await resolveTokenKey({ env: { [TOKEN_KEY_ENV]: keyHex(0xa1) } });
    assert.equal(envWin.ok, true);
    assert.equal(envWin.source, "env");
  });
}

async function checkMalformedEnv() {
  await check("malformed env key refuses without keyring fallback", async () => {
    const bad = await resolveTokenKey({ env: { [TOKEN_KEY_ENV]: "short" } });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "token_key_invalid");
    assert.match(bad.message, /refusing to fall back/);
  });
}

async function checkCustodyOff() {
  await check("custody off refuses without touching the keyring", async () => {
    const off = await resolveTokenKey({ env: { WINCH_GITHUB_CUSTODY: "off" } });
    assert.equal(off.ok, false);
    assert.equal(off.reason, "token_key_missing");
    assert.match(off.message, /custody is off/);
  });
}

function reportResults() {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) {
    console.log(`${r.ok ? "ok" : "FAIL"} - ${r.name}`);
    if (!r.ok) console.log(`  ${String(r.err?.message ?? r.err).split("\n").join("\n  ")}`);
  }
  console.log(`${results.length - failed.length}/${results.length} custody backend checks passed (${process.platform})`);
  return failed.length;
}

// The keyring write succeeded: remove the entry this run created so the
// host is left as it was.
function cleanupScratch(created) {
  if (created?.ok) {
    try { cleanupCreatedEntry(); } catch {}
  }
  if (process.platform === "win32" && process.env.WINCH_KEYRING_DIR?.startsWith(tmpdir())) {
    rmSync(process.env.WINCH_KEYRING_DIR, { recursive: true, force: true });
  }
}

async function main() {
  setupWin32Scratch();

  // ensureTokenKey injects the resolved key into the env object it is given
  // (so later calls in a process skip re-resolution) — every check gets a
  // fresh object.
  const freshEnv = () => ({});

  // A leftover entry from an earlier run would flip every true-miss
  // assertion: clear the entry first if one resolves.
  const pre = await resolveTokenKey({ env: freshEnv(), create: false });
  if (pre.ok) cleanupCreatedEntry();

  await checkReadonlyMiss(freshEnv);
  const created = await checkCreateOnMiss(freshEnv);
  await checkReadBack(freshEnv, created);
  await checkNoClobber(freshEnv, created);
  await checkEnvWins();
  await checkMalformedEnv();
  await checkCustodyOff();

  const failedCount = reportResults();
  cleanupScratch(created);
  if (failedCount) process.exit(1);
}

main();