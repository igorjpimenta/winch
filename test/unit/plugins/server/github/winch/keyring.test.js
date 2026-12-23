// keyring.test.js — keyring.js: OS keyring backend invocations, key transport
// and child-environment path handling.
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import {
  backendFor,
  runProcess,
  TOKEN_KEY_ENV,
} from "../../../../../../plugins/server/github/winch/keyring.js";
import { runScript } from "./_helpers.js";

const KEY_A = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";

test("macOS keyring write sends the key on stdin, never in argv", async () => {
  let captured = null;
  const backend = backendFor("darwin");

  const written = await backend.write({
    keyHex: KEY_A,
    run: async (invocation) => {
      captured = invocation;
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  assert.equal(written.stored, true);
  assert.deepEqual(captured.args, ["-i"]);
  assert.equal(captured.input, `add-generic-password -U -s winch-github -a token-key -w ${KEY_A}\n`);
  assert.equal(captured.args.join(" ").includes(KEY_A), false);
});

test("macOS keyring read returns the stored key and reports a locked keychain", async () => {
  const backend = backendFor("darwin");
  const found = await backend.read({ run: runScript([{ code: 0, stdout: `${KEY_A}\n` }]) });
  assert.equal(found.found, true);
  assert.equal(found.keyHex, KEY_A);
  assert.equal(found.backend, "macOS Keychain (security)");

  const locked = await backend.read({
    run: runScript([{ code: 45, stdout: "", stderr: "SecKeychainSearch: passphrase not correct" }]),
  });
  assert.equal(locked.found, false);
  assert.match(locked.error, /login keychain is locked or unreachable/);
});

test("Linux keyring read names a missing secret-tool and a silent daemon", async () => {
  const backend = backendFor("linux");
  const missing = await backend.read({ run: runScript([{ code: 1, stdout: "", stderr: "" }]) });
  assert.equal(missing.found, false);
  assert.match(missing.error, /secret-tool is not installed/);
  assert.match(missing.error, /libsecret/);

  const daemon = await backend.read({
    run: runScript([
      { code: 0, stdout: "/usr/bin/secret-tool" },
      { code: 1, stdout: "", stderr: "cannot autolaunch D-Bus without X11 $DISPLAY" },
    ]),
  });
  assert.equal(daemon.found, false);
  assert.match(daemon.error, /keyring daemon/);
});

test("Linux keyring write passes the key on stdin, not argv", async () => {
  let captured = null;
  const backend = backendFor("linux");

  const written = await backend.write({
    keyHex: KEY_A,
    run: async (invocation) => {
      captured = invocation;
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  assert.equal(written.stored, true);
  assert.equal(captured.input, `${KEY_A}\n`);
  assert.equal(captured.args.join(" ").includes(KEY_A), false);
});

test("Windows DPAPI read returns the stored key and names a missing powershell", async () => {
  const backend = backendFor("win32");
  const found = await backend.read({ run: runScript([{ code: 0, stdout: KEY_A }]) });
  assert.equal(found.found, true);
  assert.equal(found.keyHex, KEY_A);
  assert.equal(found.backend, "Windows DPAPI (Credential custody)");

  const missing = await backend.read({
    run: runScript([{ code: 127, stdout: "", stderr: "spawn powershell.exe ENOENT" }]),
  });
  assert.equal(missing.found, false);
  assert.match(missing.error, /powershell\.exe/);
});

test("Windows keyring path travels in the child env, never in the script text", async (t) => {
  const previous = process.env.WINCH_KEYRING_DIR;
  const dir = process.env.APPDATA ? "C:\\O'Brien\\keyring" : "/tmp/O'Brien/keyring";
  process.env.WINCH_KEYRING_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.WINCH_KEYRING_DIR;
    else process.env.WINCH_KEYRING_DIR = previous;
  });
  let captured = null;

  const written = await backendFor("win32").write({
    keyHex: KEY_A,
    run: async (invocation) => {
      captured = invocation;
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  assert.equal(written.stored, true);
  const command = captured.args[captured.args.length - 1];
  assert.doesNotMatch(command, /O'Brien/);
  assert.match(command, /\$env:WINCH_CUSTODY_KEYRING_DIR/);
  assert.match(command, /\$env:WINCH_CUSTODY_KEYRING_FILE/);
  assert.equal(captured.env.WINCH_CUSTODY_KEYRING_DIR, dir);
  assert.equal(captured.env.WINCH_CUSTODY_KEYRING_FILE, path.join(dir, "token-key.bin"));
});

test("runProcess reports a spawn failure without throwing", async () => {
  const result = await runProcess({
    spawnImpl: () => { throw new Error("no spawn"); },
    file: "missing-binary",
    args: [],
  });
  assert.equal(result.code, 127);
  assert.match(result.stderr, /no spawn/);
});

test("an unknown platform has no keyring backend", () => {
  assert.equal(backendFor("freebsd"), null);
  assert.equal(TOKEN_KEY_ENV, "WINCH_GITHUB_TOKEN_KEY");
});
