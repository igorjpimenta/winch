// tokens.js — WINCH_GITHUB_TOKEN_KEY parsing, AES-256-GCM encryption at rest,
// refresh leases, and the github_tokens row API. Plaintext never leaves this
// module except as bearer/refresh material passed to GitHub API requests or
// git's child environment.

import crypto from "node:crypto";

export const HOST = "github.com";
export const AAD_PREFIX = "winch-github-token:v1:";
export const REFRESH_LEASE_PREFIX = "token_refresh:";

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

function encodeTokenPayload({
  token,
  tokenType = null,
  scope = null,
  refreshToken = null,
  tokenExpiresAt = null,
  refreshTokenExpiresAt = null,
}) {
  return JSON.stringify({
    v: 2,
    token,
    tokenType: typeof tokenType === "string" && tokenType !== "" ? tokenType : null,
    scope: typeof scope === "string" ? scope : null,
    refreshToken: typeof refreshToken === "string" && refreshToken !== "" ? refreshToken : null,
    tokenExpiresAt: Number.isFinite(tokenExpiresAt) ? Math.trunc(tokenExpiresAt) : null,
    refreshTokenExpiresAt: Number.isFinite(refreshTokenExpiresAt) ? Math.trunc(refreshTokenExpiresAt) : null,
  });
}

function decodeTokenPayload(text) {
  if (typeof text !== "string" || text === "") throw new Error("empty token payload");
  if (!text.startsWith("{")) {
    return {
      token: text,
      tokenType: null,
      scope: null,
      refreshToken: null,
      tokenExpiresAt: null,
      refreshTokenExpiresAt: null,
    };
  }
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!data || data.v !== 2 || typeof data.token !== "string" || data.token === "") {
    throw new Error("malformed token payload");
  }
  return {
    token: data.token,
    tokenType: typeof data.tokenType === "string" && data.tokenType !== "" ? data.tokenType : null,
    scope: typeof data.scope === "string" ? data.scope : null,
    refreshToken: typeof data.refreshToken === "string" && data.refreshToken !== "" ? data.refreshToken : null,
    tokenExpiresAt: Number.isFinite(data.tokenExpiresAt) ? data.tokenExpiresAt : null,
    refreshTokenExpiresAt: Number.isFinite(data.refreshTokenExpiresAt) ? data.refreshTokenExpiresAt : null,
  };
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
  const encrypted = encryptToken(encodeTokenPayload({
    token,
    tokenType,
    scope,
    refreshToken,
    tokenExpiresAt,
    refreshTokenExpiresAt,
  }), keyInfo.key, host);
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
  const encrypted = encryptToken(encodeTokenPayload({
    token,
    tokenType,
    scope,
    refreshToken,
    tokenExpiresAt,
    refreshTokenExpiresAt,
  }), keyInfo.key, host);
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

export function evaluateTokenRow({ row, keyInfo, host = HOST }) {
  if (!keyInfo?.ok) {
    return tokenState({
      host,
      keyInfo,
      disabled: true,
      reason: keyInfo?.reason ?? "token_key_invalid",
    });
  }
  if (!row) {
    return tokenState({
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      disabled: true,
      reason: "unauthenticated",
      unauthenticated: true,
    });
  }
  if (row.invalidated_at != null) {
    return tokenState({
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      row,
      disabled: true,
      reason: row.invalidated_reason || "token_invalidated",
    });
  }
  if (row.key_fingerprint !== keyInfo.fingerprint) {
    return tokenState({
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      row,
      disabled: true,
      reason: "token_undecryptable",
    });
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
    return tokenState({
      host,
      keyInfo,
      keyFingerprint: keyInfo.fingerprint,
      row,
      disabled: true,
      reason: "token_undecryptable",
    });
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
