// oauth-http.js — GitHub HTTP flow for the device login and refresh grant:
// request/poll/lookup/refresh. Extracted from oauth.js for size; the module
// only talks HTTP and parses responses — storage stays in tokens.js and the
// orchestration in oauth.js.

import { VERSION } from "./version.js";
import {
  API_BASE,
  DEFAULT_DEVICE_CLIENT_ID,
  DEVICE_CODE_URL,
  DEVICE_GRANT_TYPE,
  OAUTH_SCOPE,
  REFRESH_GRANT_TYPE,
  TOKEN_URL,
  redact,
} from "./oauth.js";

const REFRESH_REJECTED_ERRORS = new Set([
  "bad_refresh_token",
  "incorrect_client_credentials",
  "unsupported_grant_type",
  "access_denied",
]);

export function parseJsonOrNull(text) {
  if (typeof text !== "string" || text === "") return null;
  try { return JSON.parse(text); } catch { return null; }
}

async function postDeviceCode({ fetchImpl, clientId, scope, version, timeoutMs }) {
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
  return { res, text };
}

function assertDeviceCodeOk(res, data, text, clientId) {
  if (!res.ok) {
    const detail = data?.error_description || data?.error || text || `HTTP ${res.status}`;
    throw new Error(`GitHub device login failed: ${redact(detail, [clientId])}`);
  }
  if (data?.error) {
    const detail = data.error_description ? `${data.error}: ${data.error_description}` : data.error;
    throw new Error(`GitHub device login failed: ${redact(detail, [clientId])}`);
  }
}

export async function requestDeviceCode({
  fetchImpl = fetch,
  clientId,
  scope = OAUTH_SCOPE,
  version = VERSION,
  timeoutMs = 15_000,
} = {}) {
  const { res, text } = await postDeviceCode({ fetchImpl, clientId, scope, version, timeoutMs });
  const data = parseJsonOrNull(text);
  assertDeviceCodeOk(res, data, text, clientId);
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
  return { deviceCode, userCode, verificationUri, interval, expiresIn, scope: data?.scope ?? null };
}

function positiveSeconds(value) {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

export function parseTokenResponse(data, nowMs) {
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

async function exchangeDeviceToken({ fetchImpl, clientId, deviceCode, version, timeoutMs }) {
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
  return { res, text };
}

async function pollOnce({ fetchImpl, clientId, deviceCode, version, timeoutMs, waitSeconds }) {
  const { res, text } = await exchangeDeviceToken({ fetchImpl, clientId, deviceCode, version, timeoutMs });
  const data = parseJsonOrNull(text);
  if (typeof data?.access_token === "string" && data.access_token !== "") return { response: data };
  const error = data?.error || (!res.ok ? `HTTP ${res.status}` : null);
  if (error === "authorization_pending") return { waitSeconds };
  if (error === "slow_down") {
    return { waitSeconds: Number.isInteger(data?.interval) && data.interval > 0 ? data.interval : waitSeconds + 5 };
  }
  if (error === "expired_token") throw new Error("GitHub login timed out: device code expired");
  if (error === "access_denied") throw new Error("GitHub authorization failed: access_denied");
  if (error) {
    const detail = data?.error_description ? `${error}: ${data.error_description}` : error;
    throw new Error(`GitHub token exchange failed: ${redact(detail, [deviceCode])}`);
  }
  if (!res.ok) throw new Error(`GitHub token exchange failed: HTTP ${res.status}`);
  throw new Error("GitHub token exchange failed: provider returned no access_token");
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
    const outcome = await pollOnce({ fetchImpl, clientId, deviceCode, version, timeoutMs, waitSeconds });
    if (outcome.response) return parseTokenResponse(outcome.response, now());
    waitSeconds = outcome.waitSeconds;
  }
}

async function fetchAccount({ fetchImpl, token, version, timeoutMs }) {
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
  return { res, text };
}

export async function fetchAccountLogin({
  fetchImpl = fetch,
  token,
  version = VERSION,
  timeoutMs = 10_000,
} = {}) {
  const { res, text } = await fetchAccount({ fetchImpl, token, version, timeoutMs });
  if (!res.ok) {
    throw new Error(`GitHub account lookup failed: HTTP ${res.status}`);
  }
  const data = parseJsonOrNull(text);
  if (!data || typeof data.login !== "string" || data.login === "") {
    throw new Error("GitHub account lookup failed: no login in response");
  }
  return data.login;
}

async function postRefreshRequest({ fetchImpl, clientId, refreshToken, version, timeoutMs, secrets }) {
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
  return { res, text };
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
  const { res, text } = await postRefreshRequest({ fetchImpl, clientId, refreshToken, version, timeoutMs, secrets });
  const data = parseJsonOrNull(text);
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
