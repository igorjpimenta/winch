// oauth.js — GitHub OAuth device-flow login: no client secret or callback
// listener. Tokens are stored encrypted and never printed.

import { execFile } from "node:child_process";
import { parseTokenKey, writeTokenRow } from "./tokens.js";

export const TOKEN_URL = "https://github.com/login/oauth/access_token";
export const DEVICE_CODE_URL = "https://github.com/login/device/code";
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const API_BASE = "https://api.github.com";
export const OAUTH_SCOPE = "repo read:user";
export const DEFAULT_DEVICE_CLIENT_ID = "178c6fc778ccc68e1d6a";

export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) out = out.split(secret).join("[REDACTED]");
  }
  return out.replace(/[\r\n]+/g, " ").slice(0, 400);
}

export function parseDeviceClientId(env = process.env) {
  const raw = env?.WINCH_GITHUB_CLIENT_ID;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_DEVICE_CLIENT_ID;
  }
  const id = String(raw).trim();
  if (/\s/.test(id)) throw new Error("github: WINCH_GITHUB_CLIENT_ID must not contain whitespace");
  return id;
}

export async function requestDeviceCode({
  fetchImpl = fetch,
  clientId,
  scope = OAUTH_SCOPE,
  version = "0.0.0",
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

export async function pollDeviceToken({
  fetchImpl = fetch,
  clientId,
  deviceCode,
  interval = 5,
  expiresIn = 900,
  version = "0.0.0",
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
      return { token: data.access_token, scope: data.scope ?? null, tokenType: data.token_type ?? null };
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
  version = "0.0.0",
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
  version = "0.0.0",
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
  const clientId = parseDeviceClientId(env);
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
  writeTokenRow(store, { token: exchanged.token, accountLogin, keyInfo, at: now() });
  stdout.write(
    accountLogin
      ? `Logged in to GitHub as ${accountLogin}.\n`
      : "Logged in to GitHub; account name unavailable.\n"
  );
  return { connected: true, accountLogin };
}
