// oauth.js — GitHub OAuth device-flow login and refresh-token rotation: no
// client secret or callback listener. Tokens are stored encrypted and never
// printed.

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

export const TOKEN_URL = "https://github.com/login/oauth/access_token";
export const DEVICE_CODE_URL = "https://github.com/login/device/code";
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const REFRESH_GRANT_TYPE = "refresh_token";
export const API_BASE = "https://api.github.com";
export const OAUTH_SCOPE = "repo read:user";
export const DEFAULT_DEVICE_CLIENT_ID = "Ov23lib5oh6nQrYI2HhJ";
export const REFRESH_SKEW_MS = 5 * 60_000;
export const REFRESH_LEASE_TTL_MS = 30_000;

const REFRESH_REJECTED_ERRORS = new Set([
  "bad_refresh_token",
  "incorrect_client_credentials",
  "unsupported_grant_type",
  "access_denied",
]);

export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) out = out.split(secret).join("[REDACTED]");
  }
  return out.replace(/[\r\n]+/g, " ").slice(0, 400);
}

export async function requestDeviceCode({
  fetchImpl = fetch,
  clientId,
  scope = OAUTH_SCOPE,
  version = VERSION,
  timeoutMs = 15_000,
} = {}) {
  let res;
  let text;
  try {
    res = await fetchImpl(DEVICE_CODE_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": `winch-github/${version}`,
      },
      body: JSON.stringify({ client_id: clientId, scope }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    throw new Error(`GitHub device login failed: ${redact(err?.message ?? err, [clientId])}`);
  }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const detail = data?.error_description || data?.error || text || `HTTP ${res.status}`;
    throw new Error(`GitHub device login failed: ${redact(detail, [clientId])}`);
  }
  if (data?.error) {
    const detail = data.error_description ? `${data.error}: ${data.error_description}` : data.error;
    throw new Error(`GitHub device login failed: ${redact(detail, [clientId])}`);
  }
  const deviceCode = data?.device_code;
  const userCode = data?.user_code;
  const verificationUri = data?.verification_uri;
  if (typeof deviceCode !== "string" || deviceCode === "" ||
      typeof userCode !== "string" || userCode === "" ||
      typeof verificationUri !== "string" || verificationUri === "") {
    throw new Error("GitHub device login failed: provider returned an incomplete device code response");
  }
  const interval = Number.isInteger(data?.interval) && data.interval > 0 ? data.interval : 5;
  const expiresIn = Number.isInteger(data?.expires_in) && data.expires_in > 0 ? data.expires_in : 900;
  return {
    deviceCode,
    userCode,
    verificationUri,
    interval,
    expiresIn,
    scope: data?.scope ?? null,
  };
}

function positiveSeconds(value) {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function parseTokenResponse(data, nowMs) {
  const expiresIn = positiveSeconds(data?.expires_in);
  const refreshExpiresIn = positiveSeconds(data?.refresh_token_expires_in);
  return {
    token: data.access_token,
    scope: typeof data.scope === "string" ? data.scope : null,
    tokenType: typeof data.token_type === "string" ? data.token_type : null,
    refreshToken: typeof data.refresh_token === "string" && data.refresh_token !== ""
      ? data.refresh_token
      : null,
    tokenExpiresAt: expiresIn === null ? null : nowMs + expiresIn * 1000,
    refreshTokenExpiresAt: refreshExpiresIn === null ? null : nowMs + refreshExpiresIn * 1000,
  };
}

export async function pollDeviceToken({
  fetchImpl = fetch,
  clientId,
  deviceCode,
  interval = 5,
  expiresIn = 900,
  version = VERSION,
  timeoutMs = 15_000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
} = {}) {
  let waitSeconds = interval;
  const deadline = now() + expiresIn * 1000;
  for (;;) {
    await sleep(waitSeconds * 1000);
    if (now() >= deadline) {
      throw new Error("GitHub login timed out: device code expired");
    }
    let res;
    let text;
    try {
      res = await fetchImpl(TOKEN_URL, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "user-agent": `winch-github/${version}`,
        },
        body: JSON.stringify({
          client_id: clientId,
          device_code: deviceCode,
          grant_type: DEVICE_GRANT_TYPE,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      throw new Error(`GitHub token exchange failed: ${redact(err?.message ?? err, [deviceCode])}`);
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    if (typeof data?.access_token === "string" && data.access_token !== "") {
      return parseTokenResponse(data, now());
    }
    const error = data?.error || (!res.ok ? `HTTP ${res.status}` : null);
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      waitSeconds = Number.isInteger(data?.interval) && data.interval > 0
        ? data.interval
        : waitSeconds + 5;
      continue;
    }
    if (error === "expired_token") {
      throw new Error("GitHub login timed out: device code expired");
    }
    if (error === "access_denied") {
      throw new Error("GitHub authorization failed: access_denied");
    }
    if (error) {
      const detail = data?.error_description ? `${error}: ${data.error_description}` : error;
      throw new Error(`GitHub token exchange failed: ${redact(detail, [deviceCode])}`);
    }
    if (!res.ok) throw new Error(`GitHub token exchange failed: HTTP ${res.status}`);
    throw new Error("GitHub token exchange failed: provider returned no access_token");
  }
}

export async function fetchAccountLogin({
  fetchImpl = fetch,
  token,
  version = VERSION,
  timeoutMs = 10_000,
} = {}) {
  let res;
  let text;
  try {
    res = await fetchImpl(`${API_BASE}/user`, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": `winch-github/${version}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    throw new Error(`GitHub account lookup failed: ${redact(err?.message ?? err, [token])}`);
  }
  if (!res.ok) {
    throw new Error(`GitHub account lookup failed: HTTP ${res.status}`);
  }
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!data || typeof data.login !== "string" || data.login === "") {
    throw new Error("GitHub account lookup failed: no login in response");
  }
  return data.login;
}

export async function refreshAccessToken({
  fetchImpl = fetch,
  clientId = DEFAULT_DEVICE_CLIENT_ID,
  refreshToken,
  version = VERSION,
  timeoutMs = 15_000,
  now = Date.now,
} = {}) {
  if (typeof refreshToken !== "string" || refreshToken === "") {
    const err = new Error("GitHub token refresh failed: missing refresh_token");
    err.code = "refresh_token_rejected";
    throw err;
  }
  const secrets = [refreshToken];
  let res;
  let text;
  try {
    res = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": `winch-github/${version}`,
      },
      body: JSON.stringify({
        client_id: clientId,
        grant_type: REFRESH_GRANT_TYPE,
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    const failure = new Error(`GitHub token refresh failed: ${redact(err?.message ?? err, secrets)}`);
    failure.code = "refresh_failed";
    throw failure;
  }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (typeof data?.access_token === "string" && data.access_token !== "") {
    return parseTokenResponse(data, now());
  }
  const error = data?.error || (!res.ok ? `HTTP ${res.status}` : null);
  const detail = error
    ? (data?.error_description ? `${error}: ${data.error_description}` : error)
    : "provider returned no access_token";
  const failure = new Error(`GitHub token refresh failed: ${redact(detail, secrets)}`);
  failure.code = REFRESH_REJECTED_ERRORS.has(error) ? "refresh_token_rejected" : "refresh_failed";
  throw failure;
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
  return singleFlightRefresh(store, host, async () => {
    for (let attempt = 0; attempt <= waitAttempts; attempt++) {
      if (attempt > 0) await sleep(waitStepMs);
      const current = evaluateCredentials({ store, env, host });
      if (current.disabled || !current.connected) return current;
      if (!needsRefresh(current, { force, initialToken, skewMs, now })) return current;
      if (!current.refreshToken) {
        if (force) return current;
        return invalidateExpired(store, env, host, "token_expired", now());
      }
      if (current.refreshTokenExpiresAt !== null && current.refreshTokenExpiresAt <= now()) {
        return invalidateExpired(store, env, host, "refresh_token_expired", now());
      }
      const owner = crypto.randomUUID();
      if (!acquireRefreshLease({ store, host, owner, ttlMs: leaseTtlMs, at: now() })) continue;
      try {
        const locked = evaluateCredentials({ store, env, host });
        if (locked.disabled || !locked.connected) return locked;
        if (!needsRefresh(locked, { force, initialToken, skewMs, now })) return locked;
        if (!locked.refreshToken) {
          if (force) return locked;
          return invalidateExpired(store, env, host, "token_expired", now());
        }
        if (locked.refreshTokenExpiresAt !== null && locked.refreshTokenExpiresAt <= now()) {
          return invalidateExpired(store, env, host, "refresh_token_expired", now());
        }
        let refreshed;
        try {
          refreshed = await refreshAccessToken({
            fetchImpl,
            clientId: DEFAULT_DEVICE_CLIENT_ID,
            refreshToken: locked.refreshToken,
            version,
            now,
          });
        } catch (err) {
          if (err?.code === "refresh_token_rejected") {
            return invalidateExpired(store, env, host, "refresh_token_rejected", now());
          }
          throw err;
        }
        const updated = writeRefreshedTokenRow(store, {
          host,
          expectedTokenCiphertext: locked.row?.token_ciphertext,
          token: refreshed.token,
          tokenType: refreshed.tokenType ?? locked.tokenType,
          scope: refreshed.scope ?? locked.scope,
          refreshToken: refreshed.refreshToken,
          tokenExpiresAt: refreshed.tokenExpiresAt,
          refreshTokenExpiresAt: refreshed.refreshTokenExpiresAt,
          accountLogin: locked.row?.account_login ?? null,
          keyInfo: locked.keyInfo,
          at: now(),
        });
        const latest = evaluateCredentials({ store, env, host });
        if (updated) return latest;
        if (latest.disabled || !latest.connected) return latest;
        if (!needsRefresh(latest, { force, initialToken, skewMs, now })) return latest;
      } finally {
        releaseRefreshLease({ store, host, owner });
      }
    }
    const err = new Error("GitHub token refresh failed: another refresh is still in progress");
    err.code = "refresh_failed";
    throw err;
  });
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
  stdout.write(
    `Open this URL in your browser and enter the code:\n` +
    `${device.verificationUri}\n` +
    `  code: ${device.userCode}\n`,
  );
  if (!noOpen) {
    try {
      await openBrowser(device.verificationUri);
    } catch (err) {
      stderr.write(`github: could not open a browser automatically (${redact(err?.message ?? err, [clientId, device.deviceCode])}); open the URL above manually.\n`);
    }
  }
  const exchanged = await pollDeviceToken({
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
  let accountLogin = null;
  try {
    accountLogin = await fetchAccountLogin({ fetchImpl, token: exchanged.token, version });
  } catch (err) {
    logger?.warn?.(`winch: GitHub account lookup failed; token stored without account login`);
    stderr.write(`github: account lookup failed; token stored without account name (${redact(err?.message ?? err, [exchanged.token, device.deviceCode])}).\n`);
  }
  writeTokenRow(store, {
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
  stdout.write(
    accountLogin
      ? `Logged in to GitHub as ${accountLogin}.\n`
      : "Logged in to GitHub; account name unavailable.\n"
  );
  return { connected: true, accountLogin };
}
