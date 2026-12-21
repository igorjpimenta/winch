import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";

import {
  ensureTokenKey,
  resolveTokenKey,
  TOKEN_KEY_ENV,
} from "../../../../../../plugins/server/github/winch/custody.js";

const KEY_A = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const KEY_B = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";

function runScript(steps) {
  let call = 0;
  return async (invocation) => {
    const step = steps[Math.min(call, steps.length - 1)];
    call++;
    const result = typeof step === "function" ? await step(invocation) : step;
    return { code: 0, stdout: "", stderr: "", ...result };
  };
}

test("env custody wins and never touches the keyring", async () => {
  let ran = false;
  const resolved = await resolveTokenKey({
    env: { [TOKEN_KEY_ENV]: KEY_A.toUpperCase() },
    platform: "linux",
    run: async () => { ran = true; return { code: 0, stdout: KEY_B }; },
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.source, "env");
  assert.equal(resolved.key.toString("hex"), KEY_A);
  assert.equal(ran, false);
});

test("malformed env refuses instead of silently falling back", async () => {
  const resolved = await resolveTokenKey({
    env: { [TOKEN_KEY_ENV]: "short" },
    platform: "darwin",
    run: async () => ({ code: 0, stdout: KEY_B }),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, "token_key_invalid");
  assert.match(resolved.message, /malformed/);
  assert.match(resolved.message, /standard base64/);
  assert.match(resolved.message, /refusing to fall back/);
});

test("custody off returns a plain refusal without subprocesses", async () => {
  let ran = false;
  const resolved = await resolveTokenKey({
    env: { WINCH_GITHUB_CUSTODY: "off" },
    platform: "darwin",
    run: async () => { ran = true; return { code: 0, stdout: KEY_A }; },
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, "token_key_missing");
  assert.equal(ran, false);
});

test("macOS keyring: empty store generates, stores via stdin, and returns the generated key", async () => {
  let stored = null;
  let writeArgs = null;
  const calls = [];
  const resolved = await resolveTokenKey({
    env: {},
    platform: "darwin",
    run: runScript([
      (invocation) => {
        calls.push(invocation.args.join(" "));
        return { code: 44, stdout: "", stderr: "" };
      },
      (invocation) => {
        calls.push(invocation.args.join(" "));
        writeArgs = invocation.args;
        stored = invocation.input;
        return { code: 0, stdout: "" };
      },
    ]),
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.source, "keyring:create:macOS Keychain (security)");
  assert.match(resolved.source, /keyring:create/);
  assert.deepEqual(writeArgs, ["-i"]);
  assert.equal(stored, `add-generic-password -U -s winch-github -a token-key -w ${resolved.keyHex}\n`);
  assert.equal(writeArgs.join(" ").includes(resolved.keyHex), false);
  assert.equal(validKey(resolved.keyHex), true);
  assert.match(calls[0], /find-generic-password/);
});

test("macOS keyring: a stored key is returned on the next lookup", async () => {
  const resolved = await resolveTokenKey({
    env: {},
    platform: "darwin",
    run: runScript([{ code: 0, stdout: `${KEY_A}\n` }]),
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.key.toString("hex"), KEY_A);
  assert.equal(resolved.source, "keyring:macOS Keychain (security)");
});

test("keyring: an entry that is not a valid 32-byte key is refused, never overwritten", async () => {
  let wrote = 0;
  const resolved = await resolveTokenKey({
    env: {},
    platform: "darwin",
    create: true,
    run: runScript([
      (invocation) => {
        if (/find-generic-password/.test(invocation.args.join(" "))) return { code: 0, stdout: "a1a1\n" };
        wrote++;
        return { code: 0, stdout: "" };
      },
    ]),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, "token_key_invalid");
  assert.match(resolved.message, /not a valid 32-byte key/);
  assert.match(resolved.message, /standard base64/);
  assert.match(resolved.message, /refusing to overwrite/);
  assert.equal(wrote, 0);
});

test("macOS keyring: a locked keychain names the dependency and the env escape hatch", async () => {
  const resolved = await resolveTokenKey({
    env: {},
    platform: "darwin",
    run: runScript([{ code: 45, stdout: "", stderr: "SecKeychainSearch: The user name or passphrase you entered is not correct" }]),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, "token_key_missing");
  assert.match(resolved.message, /macOS Keychain/);
  assert.match(resolved.message, /WINCH_GITHUB_TOKEN_KEY/);
  assert.doesNotMatch(resolved.message, /a1a1/);
});

test("Linux: a missing secret-tool is named as the dependency", async () => {
  const resolved = await resolveTokenKey({
    env: {},
    platform: "linux",
    run: runScript([
      { code: 1, stdout: "", stderr: "" },
      { code: 0, stdout: "" },
    ]),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, "token_key_missing");
  assert.match(resolved.message, /secret-tool/);
  assert.match(resolved.message, /libsecret/);
  assert.match(resolved.message, /WINCH_GITHUB_TOKEN_KEY/);
});

test("Linux: no running keyring daemon is named as the dependency", async () => {
  const resolved = await resolveTokenKey({
    env: {},
    platform: "linux",
    run: runScript([
      { code: 0, stdout: "/usr/bin/secret-tool" },
      { code: 1, stdout: "", stderr: "cannot autolaunch D-Bus without X11 $DISPLAY" },
    ]),
  });
  assert.equal(resolved.ok, false);
  assert.match(resolved.message, /keyring daemon/);
  assert.match(resolved.message, /D-Bus/);
});

test("Linux: an unlocked-and-empty keyring generates and stores via stdin, not argv", async () => {
  let input = null;
  const resolved = await resolveTokenKey({
    env: {},
    platform: "linux",
    run: runScript([
      { code: 0, stdout: "/usr/bin/secret-tool" },
      { code: 1, stdout: "", stderr: "" },
      (invocation) => {
        input = invocation.input;
        return { code: 0, stdout: "" };
      },
    ]),
  });
  assert.equal(resolved.ok, true);
  assert.equal(input, `${resolved.keyHex}\n`);
});

test("Linux: a corrupt stored entry is refused, never regenerated over", async () => {
  let stored = null;
  const resolved = await resolveTokenKey({
    env: {},
    platform: "linux",
    run: runScript([
      { code: 0, stdout: "/usr/bin/secret-tool" },
      { code: 0, stdout: "not-a-key\n" },
      (invocation) => {
        stored = invocation.input;
        return { code: 0, stdout: "" };
      },
    ]),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, "token_key_invalid");
  assert.match(resolved.message, /refusing to overwrite/);
  assert.match(resolved.message, /secret-tool/);
  assert.equal(stored, null);
});

test("Linux: a base64 keyring entry resolves like the env contract", async () => {
  const base64 = Buffer.alloc(32, 0x5a).toString("base64");
  const resolved = await resolveTokenKey({
    env: {},
    platform: "linux",
    run: runScript([
      { code: 0, stdout: "/usr/bin/secret-tool" },
      { code: 0, stdout: `${base64}\n` },
    ]),
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.key.toString("base64"), base64);
  assert.equal(resolved.source, "keyring:Linux Secret Service (secret-tool)");
});

test("Windows: DPAPI read returns the stored key through powershell", async () => {
  const resolved = await resolveTokenKey({
    env: {},
    platform: "win32",
    run: runScript([{ code: 0, stdout: KEY_A }]),
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.key.toString("hex"), KEY_A);
  assert.equal(resolved.source, "keyring:Windows DPAPI (Credential custody)");
});

test("Windows: a quoted keyring path travels in the child env, never in the script text", async (t) => {
  const previous = process.env.WINCH_KEYRING_DIR;
  const dir = process.env.APPDATA ? "C:\\O'Brien\\keyring" : "/tmp/O'Brien/keyring";
  process.env.WINCH_KEYRING_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.WINCH_KEYRING_DIR;
    else process.env.WINCH_KEYRING_DIR = previous;
  });
  let captured = null;
  let calls = 0;
  const resolved = await resolveTokenKey({
    env: {},
    platform: "win32",
    run: async (invocation) => {
      calls++;
      if (calls === 1) return { code: 44, stdout: "", stderr: "" };
      captured = invocation;
      return { code: 0, stdout: "" };
    },
  });
  assert.equal(resolved.ok, true);
  const command = captured.args[captured.args.length - 1];
  assert.doesNotMatch(command, /O'Brien/);
  assert.match(command, /\$env:WINCH_CUSTODY_KEYRING_DIR/);
  assert.match(command, /\$env:WINCH_CUSTODY_KEYRING_FILE/);
  assert.equal(captured.env.WINCH_CUSTODY_KEYRING_DIR, dir);
  assert.equal(captured.env.WINCH_CUSTODY_KEYRING_FILE, path.join(dir, "token-key.bin"));
});

test("Windows: a missing powershell.exe is named as the dependency", async () => {
  const resolved = await resolveTokenKey({
    env: {},
    platform: "win32",
    run: runScript([
      { code: 127, stdout: "", stderr: "spawn powershell.exe ENOENT" },
    ]),
  });
  assert.equal(resolved.ok, false);
  assert.match(resolved.message, /powershell\.exe/);
  assert.match(resolved.message, /WINCH_GITHUB_TOKEN_KEY/);
});

test("an unknown platform refuses with the platform named", async () => {
  const resolved = await resolveTokenKey({ env: {}, platform: "freebsd", run: async () => ({ code: 0, stdout: "" }) });
  assert.equal(resolved.ok, false);
  assert.match(resolved.message, /freebsd/);
  assert.match(resolved.message, /WINCH_GITHUB_TOKEN_KEY/);
});

test("ensureTokenKey injects the key into the env object the sync callers read", async () => {
  const env = {};
  const resolved = await ensureTokenKey({
    env,
    platform: "darwin",
    run: runScript([
      { code: 44, stdout: "", stderr: "" },
      { code: 0, stdout: "" },
    ]),
  });
  assert.equal(resolved.ok, true);
  assert.equal(env[TOKEN_KEY_ENV], resolved.keyHex);
});

test("ensureTokenKey throws the plugin_disabled shape with the custody message attached", async () => {
  await assert.rejects(
    () => ensureTokenKey({
      env: {},
      platform: "linux",
      run: runScript([{ code: 1, stdout: "", stderr: "" }, { code: 0, stdout: "" }]),
    }),
    (err) => {
      assert.equal(err.code, "plugin_disabled");
      assert.equal(err.reason, "token_key_missing");
      assert.match(err.custodyMessage, /secret-tool/);
      assert.match(String(err.message), /plugin disabled: token_key_missing/);
      return true;
    },
  );
});

test("ensureTokenKey never mutates env when custody is refused", async () => {
  const env = {};
  await assert.rejects(() => ensureTokenKey({
    env,
    platform: "linux",
    run: runScript([{ code: 1, stdout: "", stderr: "" }, { code: 0, stdout: "" }]),
  }));
  assert.equal(env[TOKEN_KEY_ENV], undefined);
});

test("refusals never carry key material", async () => {
  const resolved = await resolveTokenKey({
    env: {},
    platform: "linux",
    run: runScript([
      { code: 0, stdout: "/usr/bin/secret-tool" },
      { code: 1, stdout: "", stderr: "" },
      { code: 1, stdout: "", stderr: "secret-tool: Cannot create item" },
    ]),
  });
  assert.equal(resolved.ok, false);
  assert.doesNotMatch(resolved.message, /^[0-9a-f]{64}$/m);
  assert.equal(JSON.stringify(resolved).includes(KEY_A), false);
});

function validKey(hex) {
  return /^[0-9a-f]{64}$/.test(String(hex ?? ""));
}
