// tokens.js — WINCH_GITHUB_TOKEN_KEY parsing, AES-256-GCM encryption at rest,
// refresh leases, and the github_tokens row API. Plaintext never leaves this
// module except as bearer/refresh material passed to GitHub API requests or
// git's child environment.

import crypto from "node:crypto";
import { decodeTokenPayload, decryptToken, encodeTokenPayload, encryptToken, validBase64Key } from "./token-crypto.js";

export { encryptToken, decryptToken } from "./token-crypto.js";

export const HOST = "github.com";
export const AAD_PREFIX = "winch-github-token:v1:";
export const REFRESH_LEASE_PREFIX = "token_refresh:";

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

function encryptedTokenPayload({ token, tokenType, scope, refreshToken, tokenExpiresAt, refreshTokenExpiresAt, keyInfo, host }) {
  return encryptToken(encodeTokenPayload({
    token,
    tokenType,
    scope,
    refreshToken,
    tokenExpiresAt,
    refreshTokenExpiresAt,
  }), keyInfo.key, host);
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

export function writeTokenRow(store, {
  host = HOST,
  token,
  tokenType = null,
  scope = null,
  refreshToken = null,
  tokenExpiresAt = null,
  refreshTokenExpiresAt = null,
  accountLogin = null,
  keyInfo,
  at = Date.now(),
} = {}) {
  if (!keyInfo?.ok) throw new Error(`plugin disabled: ${keyInfo?.reason ?? "token_key_invalid"}`);
  const encrypted = encryptedTokenPayload({ token, tokenType, scope, refreshToken, tokenExpiresAt, refreshTokenExpiresAt, keyInfo, host });
  upsertTokenRow(store, { host, accountLogin, encrypted, keyInfo, at });
  return readTokenRow(store, host);
}

function upsertTokenRow(store, { host, accountLogin, encrypted, keyInfo, at }) {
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
}

export function writeRefreshedTokenRow(store, {
  host = HOST,
  expectedTokenCiphertext,
  token,
  tokenType = null,
  scope = null,
  refreshToken = null,
  tokenExpiresAt = null,
  refreshTokenExpiresAt = null,
  accountLogin = null,
  keyInfo,
  at = Date.now(),
} = {}) {
  if (!keyInfo?.ok) throw new Error(`plugin disabled: ${keyInfo?.reason ?? "token_key_invalid"}`);
  if (typeof expectedTokenCiphertext !== "string" || expectedTokenCiphertext === "") {
    throw new Error("github: expected token ciphertext is required");
  }
  const encrypted = encryptedTokenPayload({ token, tokenType, scope, refreshToken, tokenExpiresAt, refreshTokenExpiresAt, keyInfo, host });
  return updateRefreshedTokenRow(store, { host, accountLogin, encrypted, keyInfo, at, expectedTokenCiphertext });
}

function updateRefreshedTokenRow(store, { host, accountLogin, encrypted, keyInfo, at, expectedTokenCiphertext }) {
  const result = store.db.prepare(`
    UPDATE github_tokens
       SET token_ciphertext=?,
           token_iv=?,
           token_tag=?,
           key_fingerprint=?,
           account_login=COALESCE(?, account_login),
           invalidated_at=NULL,
           invalidated_reason=NULL,
           updated_at=?
     WHERE host=? AND token_ciphertext=? AND invalidated_at IS NULL
  `).run(
    encrypted.token_ciphertext,
    encrypted.token_iv,
    encrypted.token_tag,
    keyInfo.fingerprint,
    accountLogin,
    at,
    host,
    expectedTokenCiphertext,
  );
  return result.changes > 0;
}

export function acquireRefreshLease({ store, host = HOST, owner, ttlMs, at = Date.now() } = {}) {
  if (typeof owner !== "string" || owner === "") throw new Error("github: refresh lease owner is required");
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("github: refresh lease ttlMs must be positive");
  const name = `${REFRESH_LEASE_PREFIX}${host}`;
  const db = store.db;
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(
      "SELECT owner, expires_at FROM github_poll_leases WHERE name=?"
    ).get(name);
    if (row && row.owner !== owner && row.expires_at > at) {
      db.exec("COMMIT");
      return false;
    }
    db.prepare(`
      INSERT INTO github_poll_leases(name, owner, expires_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        owner=excluded.owner,
        expires_at=excluded.expires_at,
        updated_at=excluded.updated_at
    `).run(name, owner, at + ttlMs, at);
    db.exec("COMMIT");
    return true;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

export function releaseRefreshLease({ store, host = HOST, owner } = {}) {
  try {
    return store.db.prepare(
      "DELETE FROM github_poll_leases WHERE name=? AND owner=?"
    ).run(`${REFRESH_LEASE_PREFIX}${host}`, owner).changes > 0;
  } catch {
    return false;
  }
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

function tokenState({
  host,
  keyInfo,
  keyFingerprint = null,
  row = null,
  token = null,
  connected = false,
  disabled = false,
  reason = null,
  unauthenticated = false,
  payload = null,
}) {
  return {
    host,
    keyInfo,
    keyFingerprint,
    token,
    tokenType: payload?.tokenType ?? null,
    scope: payload?.scope ?? null,
    refreshToken: payload?.refreshToken ?? null,
    tokenExpiresAt: payload?.tokenExpiresAt ?? null,
    refreshTokenExpiresAt: payload?.refreshTokenExpiresAt ?? null,
    row,
    connected,
    disabled,
    reason,
    unauthenticated,
  };
}

function rowState({ host, keyInfo, row = null, disabled, reason, unauthenticated = false }) {
  return tokenState({
    host,
    keyInfo,
    keyFingerprint: keyInfo.fingerprint,
    row,
    disabled,
    reason,
    unauthenticated,
  });
}

export function evaluateTokenRow({ row, keyInfo, host = HOST }) {
  if (!keyInfo?.ok) {
    return tokenState({ host, keyInfo, disabled: true, reason: keyInfo?.reason ?? "token_key_invalid" });
  }
  if (!row) return rowState({ host, keyInfo, row: null, disabled: true, reason: "unauthenticated", unauthenticated: true });
  if (row.invalidated_at !== null && row.invalidated_at !== undefined) {
    return rowState({ host, keyInfo, row, disabled: true, reason: row.invalidated_reason || "token_invalidated" });
  }
  if (row.key_fingerprint !== keyInfo.fingerprint) {
    return rowState({ host, keyInfo, row, disabled: true, reason: "token_undecryptable" });
  }
  try {
    const payload = decodeTokenPayload(decryptToken(row, keyInfo.key, host));
    return tokenState({
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      row,
      token: payload.token,
      payload,
      connected: true,
    });
  } catch {
    return rowState({ host, keyInfo, row, disabled: true, reason: "token_undecryptable" });
  }
}

export function evaluateCredentials({ store, env = process.env, host = HOST } = {}) {
  const keyInfo = parseTokenKey(env);
  const row = store ? readTokenRow(store, host) : null;
  return evaluateTokenRow({ row, keyInfo, host });
}

export function assertUsableState(state) {
  if (state.disabled) {
    const err = new Error(`plugin disabled: ${state.reason}`);
    err.code = "plugin_disabled";
    err.reason = state.reason;
    throw err;
  }
  if (!state.connected) {
    const err = new Error("plugin disabled: unauthenticated");
    err.code = "plugin_disabled";
    err.reason = "unauthenticated";
    throw err;
  }
  return state;
}

export function assertUsableCredentials({ store, env = process.env, host = HOST } = {}) {
  return assertUsableState(evaluateCredentials({ store, env, host }));
}
