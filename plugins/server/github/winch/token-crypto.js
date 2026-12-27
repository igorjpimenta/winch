// token-crypto.js — AES-256-GCM payload encode/decode for the github_tokens
// row. Extracted from tokens.js for size; plaintext never leaves this module
// except as bearer/refresh material passed to GitHub API requests or git's
// child environment.

import crypto from "node:crypto";
import { AAD_PREFIX, HOST } from "./tokens.js";

export function validBase64Key(raw) {
  if (/^[A-Za-z0-9+/]{43}=$/.test(raw) || /^[A-Za-z0-9+/]{43}$/.test(raw)) {
    const buf = Buffer.from(raw, "base64");
    if (buf.length !== 32) return null;
    const canonical = buf.toString("base64");
    if (canonical !== raw && canonical.replace(/=$/, "") !== raw) return null;
    return buf;
  }
  return null;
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

export function encodeTokenPayload({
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

export function decodeTokenPayload(text) {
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
  try { data = JSON.parse(text); } catch { data = null; }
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
