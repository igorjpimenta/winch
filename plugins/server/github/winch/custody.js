// custody.js — token-key custody resolution: env first, OS keyring second.
// The key material never appears in a message. WINCH_GITHUB_CUSTODY=off
// disables the keyring path entirely (tests, strict operators).

import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { parseTokenKey } from "./tokens.js";
import { backendFor, runProcess, TOKEN_KEY_ENV } from "./keyring.js";

export { TOKEN_KEY_ENV };

function fingerprintOf(key) {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function ok(keyHex, source) {
  return { ok: true, key: Buffer.from(keyHex, "hex"), fingerprint: fingerprintOf(keyHex), reason: null, source, keyHex };
}

function refusal(reason, detail) {
  const hatch = `Set ${TOKEN_KEY_ENV} (32 random bytes as 64 hex characters or standard base64) to use env custody instead.`;
  return {
    ok: false,
    key: null,
    fingerprint: null,
    reason,
    source: null,
    message: `credential custody: no key source — ${detail} ${hatch}`,
  };
}

function firstLine(text) {
  return String(text ?? "").trim().split("\n")[0]?.slice(0, 200) ?? "";
}

function envResult(env) {
  const raw = env?.[TOKEN_KEY_ENV];
  if (raw === undefined || raw === null || raw === "") return null;
  const parsed = parseTokenKey(env);
  if (parsed.ok) return { ...ok(parsed.key.toString("hex"), "env"), fingerprint: parsed.fingerprint };
  return {
    ...refusal("token_key_invalid", `${TOKEN_KEY_ENV} is set but not 32 bytes as 64 hex characters or standard base64.`),
    message: `credential custody: ${TOKEN_KEY_ENV} is set but malformed — expected 32 bytes as 64 hex characters or standard base64; refusing to fall back to the keyring so a typo cannot be silently masked.`,
  };
}

function custodyOffRefusal(env) {
  if (env?.WINCH_GITHUB_CUSTODY !== "off") return null;
  return refusal("token_key_missing", `custody is off (${TOKEN_KEY_ENV} not set, WINCH_GITHUB_CUSTODY=off).`);
}

async function readKeyring(backend, runFn) {
  try {
    return { read: await backend.read({ run: runFn }) };
  } catch (err) {
    return {
      error: refusal("token_key_missing", `the OS keyring lookup failed: ${firstLine(String(err?.message ?? err))}`),
    };
  }
}

function resolveRead(read) {
  if (read.found && read.keyHex) return ok(read.keyHex, `keyring:${read.backend}`);
  if (read.found) {
    // Unparsable may be somebody's real key: overwriting destroys it and
    // orphans every stored token.
    return refusal("token_key_invalid", `the ${read.backend} holds a key entry that is not a valid 32-byte key (64 hex characters or standard base64); refusing to overwrite it — clear the entry or set ${TOKEN_KEY_ENV}.`);
  }
  if (read.error) {
    return refusal("token_key_missing", `${read.backend} is unavailable — missing dependency or locked store (${read.error}).`);
  }
  return null;
}

async function createKeyringKey({ backend, runFn, backendName }) {
  const keyHex = crypto.randomBytes(32).toString("hex");
  let written;
  try {
    written = await backend.write({ run: runFn, keyHex });
  } catch (err) {
    return refusal("token_key_missing", `the OS keyring write failed: ${firstLine(String(err?.message ?? err))}`);
  }
  if (!written.stored) {
    return refusal("token_key_missing", `${backendName} could not store a new key (${written.error}).`);
  }
  return ok(keyHex, `keyring:create:${backendName}`);
}

// Malformed env is a refusal — silent keyring fallback would mask the
// operator's mistake. create:false is read-only; generation only on a
// create-mode miss.
export async function resolveTokenKey({
  env = process.env,
  platform = process.platform,
  spawnImpl = spawn,
  run = null,
  create = true,
} = {}) {
  const fromEnv = envResult(env);
  if (fromEnv) return fromEnv;
  const off = custodyOffRefusal(env);
  if (off) return off;
  const backend = backendFor(platform);
  if (!backend) {
    return refusal("token_key_missing", `${TOKEN_KEY_ENV} is unset and there is no keyring backend for platform "${platform}".`);
  }
  const runFn = run ?? ((call) => runProcess({ spawnImpl, ...call }));
  const { read, error } = await readKeyring(backend, runFn);
  if (error) return error;
  const resolved = resolveRead(read);
  if (resolved) return resolved;
  if (!create) return refusal("token_key_missing", `${TOKEN_KEY_ENV} is unset and the keyring holds no key yet.`);
  return createKeyringKey({ backend, runFn, backendName: read.backend });
}

// Injects into the caller's env object so the key resolves once per
// process. Throws `plugin disabled: <reason>` like the plugin's other
// refusals.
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
