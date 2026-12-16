// tokens.js — WINCH_GITHUB_TOKEN_KEY parsing, AES-256-GCM encryption at rest,
// and the github_tokens row API. Plaintext never leaves this module except as
// the bearer token passed to GitHub API headers or git's child environment.

import crypto from "node:crypto";

export const HOST = "github.com";
export const AAD_PREFIX = "winch-github-token:v1:";

function validBase64Key(raw) {
  if (/^[A-Za-z0-9+/]{43}=$/.test(raw) || /^[A-Za-z0-9+/]{43}$/.test(raw)) {
    const buf = Buffer.from(raw, "base64");
    if (buf.length !== 32) return null;
    const canonical = buf.toString("base64");
    if (canonical !== raw && canonical.replace(/=$/, "") !== raw) return null;
    return buf;
  }
  return null;
}

export function parseTokenKey(env = process.env) {
  const raw = env?.WINCH_GITHUB_TOKEN_KEY;
  if (raw === undefined || raw === null || raw === "") {
    return { ok: false, key: null, fingerprint: null, reason: "token_key_missing" };
  }
  if (typeof raw !== "string") {
    return { ok: false, key: null, fingerprint: null, reason: "token_key_invalid" };
  }
  let key = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) key = Buffer.from(raw, "hex");
  else key = validBase64Key(raw);
  if (!key || key.length !== 32) {
    return { ok: false, key: null, fingerprint: null, reason: "token_key_invalid" };
  }
  const fingerprint = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  return { ok: true, key, fingerprint, reason: null };
}

export function encryptToken(token, key, host = HOST) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("github: token key must be 32 bytes");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${AAD_PREFIX}${host}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(String(token), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    token_ciphertext: ciphertext.toString("base64"),
    token_iv: iv.toString("base64"),
    token_tag: tag.toString("base64"),
  };
}

export function decryptToken(encrypted, key, host = HOST) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("github: token key must be 32 bytes");
  const iv = Buffer.from(encrypted.token_iv, "base64");
  const tag = Buffer.from(encrypted.token_tag, "base64");
  const ciphertext = Buffer.from(encrypted.token_ciphertext, "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("github: malformed token ciphertext");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`${AAD_PREFIX}${host}`, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function tableExists(store, name) {
  try {
    return Boolean(store.db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?"
    ).get(name));
  } catch {
    return false;
  }
}

export function readTokenRow(store, host = HOST) {
  if (!tableExists(store, "github_tokens")) return null;
  return store.db.prepare("SELECT * FROM github_tokens WHERE host=?").get(host) ?? null;
}

export function writeTokenRow(store, { host = HOST, token, accountLogin = null, keyInfo, at = Date.now() } = {}) {
  if (!keyInfo?.ok) throw new Error(`plugin disabled: ${keyInfo?.reason ?? "token_key_invalid"}`);
  const encrypted = encryptToken(token, keyInfo.key, host);
  store.db.prepare(`
    INSERT INTO github_tokens(
      host, account_login, token_ciphertext, token_iv, token_tag,
      key_fingerprint, invalidated_at, invalidated_reason, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)
    ON CONFLICT(host) DO UPDATE SET
      account_login=excluded.account_login,
      token_ciphertext=excluded.token_ciphertext,
      token_iv=excluded.token_iv,
      token_tag=excluded.token_tag,
      key_fingerprint=excluded.key_fingerprint,
      invalidated_at=NULL,
      invalidated_reason=NULL,
      updated_at=excluded.updated_at
  `).run(
    host,
    accountLogin,
    encrypted.token_ciphertext,
    encrypted.token_iv,
    encrypted.token_tag,
    keyInfo.fingerprint,
    at,
  );
  return readTokenRow(store, host);
}

export function markTokenInvalidated(store, host = HOST, reason = "token_invalidated", at = Date.now()) {
  if (!tableExists(store, "github_tokens")) return false;
  const result = store.db.prepare(`
    UPDATE github_tokens
       SET invalidated_at=COALESCE(invalidated_at, ?),
           invalidated_reason=COALESCE(invalidated_reason, ?),
           updated_at=?
     WHERE host=?
  `).run(at, reason, at, host);
  return result.changes > 0;
}

export function deleteTokenRow(store, host = HOST) {
  if (!tableExists(store, "github_tokens")) return false;
  return store.db.prepare("DELETE FROM github_tokens WHERE host=?").run(host).changes > 0;
}

export function evaluateTokenRow({ row, keyInfo, host = HOST }) {
  if (!keyInfo?.ok) {
    return {
      host,
      keyInfo,
      keyFingerprint: null,
      token: null,
      row,
      connected: false,
      disabled: true,
      reason: keyInfo?.reason ?? "token_key_invalid",
      unauthenticated: false,
    };
  }
  if (!row) {
    return {
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      token: null,
      row: null,
      connected: false,
      disabled: false,
      reason: null,
      unauthenticated: true,
    };
  }
  if (row.invalidated_at != null) {
    return {
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      token: null,
      row,
      connected: false,
      disabled: true,
      reason: row.invalidated_reason || "token_invalidated",
      unauthenticated: false,
    };
  }
  if (row.key_fingerprint !== keyInfo.fingerprint) {
    return {
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      token: null,
      row,
      connected: false,
      disabled: true,
      reason: "token_undecryptable",
      unauthenticated: false,
    };
  }
  try {
    const token = decryptToken(row, keyInfo.key, host);
    if (!token) throw new Error("empty token");
    return {
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      token,
      row,
      connected: true,
      disabled: false,
      reason: null,
      unauthenticated: false,
    };
  } catch {
    return {
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      token: null,
      row,
      connected: false,
      disabled: true,
      reason: "token_undecryptable",
      unauthenticated: false,
    };
  }
}

export function evaluateCredentials({ store, env = process.env, host = HOST } = {}) {
  const keyInfo = parseTokenKey(env);
  const row = store ? readTokenRow(store, host) : null;
  return evaluateTokenRow({ row, keyInfo, host });
}

export function assertUsableCredentials({ store, env = process.env, host = HOST } = {}) {
  const state = evaluateCredentials({ store, env, host });
  if (state.disabled) {
    const err = new Error(`plugin disabled: ${state.reason}`);
    err.code = "plugin_disabled";
    err.reason = state.reason;
    throw err;
  }
  if (!state.connected) {
    const err = new Error("unauthenticated — run winch plugins github login");
    err.code = "unauthenticated";
    throw err;
  }
  return state;
}
