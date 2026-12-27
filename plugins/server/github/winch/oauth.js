// GitHub OAuth device flow and refresh-token rotation: no client secret, no
// callback listener. Tokens are stored encrypted, never printed.

import crypto from "node:crypto";
import { VERSION } from "./version.js";
import { execFile } from "node:child_process";
import {
  HOST,
  acquireRefreshLease,
  assertUsableState,
  evaluateCredentials,
  markTokenInvalidated,
  parseTokenKey,
  releaseRefreshLease,
  writeRefreshedTokenRow,
  writeTokenRow,
} from "./tokens.js";
import { ensureTokenKey } from "./custody.js";
import { requestDeviceCode, pollDeviceToken, fetchAccountLogin, refreshAccessToken } from "./oauth-http.js";

export { requestDeviceCode, pollDeviceToken, fetchAccountLogin, refreshAccessToken } from "./oauth-http.js";

export const TOKEN_URL = "https://github.com/login/oauth/access_token";
export const DEVICE_CODE_URL = "https://github.com/login/device/code";
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const REFRESH_GRANT_TYPE = "refresh_token";
export const API_BASE = "https://api.github.com";
export const OAUTH_SCOPE = "repo read:user";
export const DEFAULT_DEVICE_CLIENT_ID = "Ov23lib5oh6nQrYI2HhJ";
export const REFRESH_SKEW_MS = 5 * 60_000;
export const REFRESH_LEASE_TTL_MS = 30_000;

export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) out = out.split(secret).join("[REDACTED]");
  }
  return out.replace(/[\r\n]+/g, " ").slice(0, 400);
}

const refreshInFlight = new WeakMap();

function singleFlightRefresh(store, host, run) {
  let hosts = refreshInFlight.get(store);
  if (!hosts) {
    hosts = new Map();
    refreshInFlight.set(store, hosts);
  }
  const existing = hosts.get(host);
  if (existing) return existing;
  const pending = run().finally(() => {
    const current = refreshInFlight.get(store);
    if (!current) return;
    if (current.get(host) === pending) current.delete(host);
    if (current.size === 0) refreshInFlight.delete(store);
  });
  hosts.set(host, pending);
  return pending;
}

function invalidateExpired(store, env, host, reason, at) {
  markTokenInvalidated(store, host, reason, at);
  return evaluateCredentials({ store, env, host });
}

function needsRefresh(state, { force, initialToken, skewMs, now }) {
  const unexpired = state.tokenExpiresAt !== null && now() + skewMs < state.tokenExpiresAt;
  if (unexpired || state.tokenExpiresAt === null) {
    return force && state.token === initialToken;
  }
  return true;
}

async function refreshLeaseLoop(s) {
  for (let attempt = 0; attempt <= s.waitAttempts; attempt++) {
    if (attempt > 0) await s.sleep(s.waitStepMs);
    const current = evaluateCredentials({ store: s.store, env: s.env, host: s.host });
    if (current.disabled || !current.connected) return current;
    if (!needsRefresh(current, { force: s.force, initialToken: s.initialToken, skewMs: s.skewMs, now: s.now })) return current;
    if (!current.refreshToken) {
      if (s.force) return current;
      return invalidateExpired(s.store, s.env, s.host, "token_expired", s.now());
    }
    if (current.refreshTokenExpiresAt !== null && current.refreshTokenExpiresAt <= s.now()) {
      return invalidateExpired(s.store, s.env, s.host, "refresh_token_expired", s.now());
    }
    const outcome = await refreshWithLease(s, current);
    if (outcome !== null && outcome !== undefined) return outcome;
  }
  const err = new Error("GitHub token refresh failed: another refresh is still in progress");
  err.code = "refresh_failed";
  throw err;
}

async function refreshWithLease(s, current) {
  const owner = crypto.randomUUID();
  if (!acquireRefreshLease({ store: s.store, host: s.host, owner, ttlMs: s.leaseTtlMs, at: s.now() })) return null;
  try {
    return await lockedRefresh(s, owner, current);
  } finally {
    releaseRefreshLease({ store: s.store, host: s.host, owner });
  }
}

async function lockedRefresh(s, owner, current) {
  const locked = evaluateCredentials({ store: s.store, env: s.env, host: s.host });
  if (locked.disabled || !locked.connected) return locked;
  if (!needsRefresh(locked, { force: s.force, initialToken: s.initialToken, skewMs: s.skewMs, now: s.now })) return locked;
  if (!locked.refreshToken) {
    if (s.force) return locked;
    return invalidateExpired(s.store, s.env, s.host, "token_expired", s.now());
  }
  if (locked.refreshTokenExpiresAt !== null && locked.refreshTokenExpiresAt <= s.now()) {
    return invalidateExpired(s.store, s.env, s.host, "refresh_token_expired", s.now());
  }
  const refreshed = await requestRefreshedToken(s, locked);
  const updated = writeRefreshedTokenRow(s.store, {
    host: s.host, expectedTokenCiphertext: locked.row?.token_ciphertext,
    token: refreshed.token, tokenType: refreshed.tokenType ?? locked.tokenType,
    scope: refreshed.scope ?? locked.scope, refreshToken: refreshed.refreshToken,
    tokenExpiresAt: refreshed.tokenExpiresAt, refreshTokenExpiresAt: refreshed.refreshTokenExpiresAt,
    accountLogin: locked.row?.account_login ?? null, keyInfo: locked.keyInfo, at: s.now(),
  });
  const latest = evaluateCredentials({ store: s.store, env: s.env, host: s.host });
  if (updated) return latest;
  if (latest.disabled || !latest.connected) return latest;
  if (!needsRefresh(latest, { force: s.force, initialToken: s.initialToken, skewMs: s.skewMs, now: s.now })) return latest;
  return null;
}

async function requestRefreshedToken(s, locked) {
  try {
    return await refreshAccessToken({
      fetchImpl: s.fetchImpl,
      clientId: DEFAULT_DEVICE_CLIENT_ID,
      refreshToken: locked.refreshToken,
      version: s.version,
      now: s.now,
    });
  } catch (err) {
    if (err?.code === "refresh_token_rejected") {
      return invalidateExpired(s.store, s.env, s.host, "refresh_token_rejected", s.now());
    }
    throw err;
  }
}

async function refreshCredentials({
  store,
  env = process.env,
  host = HOST,
  fetchImpl = fetch,
  now = Date.now,
  version = VERSION,
  skewMs = REFRESH_SKEW_MS,
  leaseTtlMs = REFRESH_LEASE_TTL_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  waitAttempts = 50,
  waitStepMs = 200,
  force = false,
} = {}) {
  await ensureTokenKey({ env });
  const immediate = evaluateCredentials({ store, env, host });
  if (immediate.disabled || !immediate.connected) return immediate;
  const initialToken = immediate.token;
  if (!force && !needsRefresh(immediate, { force, initialToken, skewMs, now })) return immediate;
  if (force && !immediate.refreshToken) return immediate;
  return singleFlightRefresh(store, host, () => refreshLeaseLoop({
    store, env, host, fetchImpl, now, version, skewMs, leaseTtlMs, sleep,
    waitAttempts, waitStepMs, force, initialToken,
  }));
}

export async function ensureFreshCredentials(options = {}) {
  return refreshCredentials({ ...options, force: false });
}

export async function refreshStoredCredentials(options = {}) {
  return refreshCredentials({ ...options, force: true });
}

export async function requireFreshCredentials(options = {}) {
  return assertUsableState(await ensureFreshCredentials(options));
}

export function defaultOpenBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 5000 }, (err) => (err ? reject(err) : resolve()));
  });
}

export async function runDeviceLoginFlow({
  store,
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  version = VERSION,
  fetchImpl = fetch,
  openBrowser = defaultOpenBrowser,
  noOpen = false,
  timeoutMs = 15_000,
  sleep,
  now = Date.now,
  logger,
} = {}) {
  const keyInfo = parseTokenKey(env);
  if (!keyInfo.ok) throw new Error(`plugin disabled: ${keyInfo.reason}`);
  const clientId = DEFAULT_DEVICE_CLIENT_ID;
  const device = await requestDeviceCode({ fetchImpl, clientId, version, timeoutMs });
  await announceDeviceCode({ device, stdout, stderr, openBrowser, noOpen, clientId });
  const exchanged = await awaitDeviceToken({ fetchImpl, clientId, device, version, timeoutMs, sleep, now });
  const accountLogin = await lookupAccountLogin({ fetchImpl, token: exchanged.token, version, logger, stderr, device, clientId });
  storeExchangedToken(store, { exchanged, accountLogin, keyInfo, now });
  announceLogin(accountLogin, stdout);
  return { connected: true, accountLogin };
}

async function announceDeviceCode({ device, stdout, stderr, openBrowser, noOpen, clientId }) {
  stdout.write(
    `Open this URL in your browser and enter the code:\n` +
    `${device.verificationUri}\n` +
    `  code: ${device.userCode}\n`,
  );
  if (noOpen) return;
  try {
    await openBrowser(device.verificationUri);
  } catch (err) {
    stderr.write(`github: could not open a browser automatically (${redact(err?.message ?? err, [clientId, device.deviceCode])}); open the URL above manually.\n`);
  }
}

async function awaitDeviceToken({ fetchImpl, clientId, device, version, timeoutMs, sleep, now }) {
  return pollDeviceToken({
    fetchImpl,
    clientId,
    deviceCode: device.deviceCode,
    interval: device.interval,
    expiresIn: device.expiresIn,
    version,
    timeoutMs,
    sleep,
    now,
  });
}

async function lookupAccountLogin({ fetchImpl, token, version, logger, stderr, device, clientId }) {
  try {
    return await fetchAccountLogin({ fetchImpl, token, version });
  } catch (err) {
    logger?.warn?.(`winch: GitHub account lookup failed; token stored without account login`);
    stderr.write(`github: account lookup failed; token stored without account name (${redact(err?.message ?? err, [token, device.deviceCode])}).\n`);
    return null;
  }
}

function storeExchangedToken(store, { exchanged, accountLogin, keyInfo, now }) {
  return writeTokenRow(store, {
    token: exchanged.token,
    tokenType: exchanged.tokenType,
    scope: exchanged.scope,
    refreshToken: exchanged.refreshToken,
    tokenExpiresAt: exchanged.tokenExpiresAt,
    refreshTokenExpiresAt: exchanged.refreshTokenExpiresAt,
    accountLogin,
    keyInfo,
    at: now(),
  });
}

function announceLogin(accountLogin, stdout) {
  stdout.write(
    accountLogin
      ? `Logged in to GitHub as ${accountLogin}.\n`
      : "Logged in to GitHub; account name unavailable.\n"
  );
}
