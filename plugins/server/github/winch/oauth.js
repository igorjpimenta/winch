// oauth.js — GitHub OAuth App authorization-code flow over a loopback
// callback. The client secret stays in the POST body; tokens are never put in
// a URL, log line, or error string.

import crypto from "node:crypto";
import http from "node:http";
import { execFile } from "node:child_process";
import { parseTokenKey, writeTokenRow } from "./tokens.js";

export const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const TOKEN_URL = "https://github.com/login/oauth/access_token";
export const API_BASE = "https://api.github.com";
export const OAUTH_SCOPE = "repo read:user";
export const DEFAULT_REDIRECT_URI = "http://127.0.0.1:38294/github/callback";
export const CALLBACK_PATH = "/github/callback";

export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) out = out.split(secret).join("[REDACTED]");
  }
  return out.replace(/[\r\n]+/g, " ").slice(0, 400);
}

function htmlEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function callbackPage(title, message) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${htmlEscape(title)}</title></head>` +
    `<body><h1>${htmlEscape(title)}</h1><p>${htmlEscape(message)}</p></body></html>`;
}

export function resolveRedirectUri(env = process.env) {
  const raw = env?.WINCH_GITHUB_REDIRECT_URI;
  const value = raw === undefined || raw === null || String(raw).trim() === ""
    ? DEFAULT_REDIRECT_URI
    : String(raw).trim();
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`github: WINCH_GITHUB_REDIRECT_URI is not a valid URL: ${JSON.stringify(value)}`);
  }
  if (url.protocol !== "http:") {
    throw new Error(`github: WINCH_GITHUB_REDIRECT_URI must use http:// loopback, got ${url.protocol}`);
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) {
    throw new Error(`github: WINCH_GITHUB_REDIRECT_URI must be loopback (127.0.0.1, localhost or ::1), got ${url.hostname}`);
  }
  if (url.username || url.password) {
    throw new Error("github: WINCH_GITHUB_REDIRECT_URI must not carry credentials");
  }
  if (url.pathname !== CALLBACK_PATH) {
    throw new Error(`github: WINCH_GITHUB_REDIRECT_URI path must be ${CALLBACK_PATH}, got ${url.pathname}`);
  }
  if (url.search || url.hash) {
    throw new Error("github: WINCH_GITHUB_REDIRECT_URI must not carry a query or fragment");
  }
  const port = url.port === "" ? 80 : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`github: WINCH_GITHUB_REDIRECT_URI has an invalid port`);
  }
  const bindHost = hostname === "localhost" ? "127.0.0.1" : hostname;
  return {
    uri: `${url.protocol}//${url.host}${url.pathname}`,
    hostname,
    bindHost,
    port,
    path: url.pathname,
  };
}

export function parseClientCredentials(env = process.env) {
  const id = env?.WINCH_GITHUB_CLIENT_ID;
  const secret = env?.WINCH_GITHUB_CLIENT_SECRET;
  if (typeof id !== "string" || id.trim() === "" || /\s/.test(id)) {
    throw new Error("github: WINCH_GITHUB_CLIENT_ID is required for login");
  }
  if (typeof secret !== "string" || secret.trim() === "" || /\s/.test(secret)) {
    throw new Error("github: WINCH_GITHUB_CLIENT_SECRET is required for login");
  }
  return { clientId: id, clientSecret: secret };
}

export function authorizeUrl({ clientId, redirectUri, state, scope = OAUTH_SCOPE }) {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", scope);
  url.searchParams.set("state", state);
  return url.toString();
}

function stateMatches(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function listenForCallback({
  host,
  port,
  path: callbackPath = CALLBACK_PATH,
  state,
  timeoutMs = 300_000,
} = {}) {
  return new Promise((resolveStart, rejectStart) => {
    let settled = false;
    let resolveResult;
    let rejectResult;
    const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
    // Callers can attach later; avoid an unhandled rejection while the bind
    // promise is still being delivered.
    result.catch(() => {});

    const settle = (ok, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolveResult(value);
      else rejectResult(value);
    };

    const server = http.createServer((req, res) => {
      let url;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        res.end("bad request");
        return;
      }
      if (url.pathname !== callbackPath) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
      if (req.method !== "GET") {
        res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
        res.end("method not allowed");
        return;
      }
      const actualState = url.searchParams.get("state") ?? "";
      if (!stateMatches(state, actualState)) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(callbackPage("Authorization rejected", "State mismatch. Return to the terminal for the correct URL."));
        return;
      }
      const providerError = url.searchParams.get("error");
      if (providerError) {
        const description = url.searchParams.get("error_description") || "";
        const message = `${providerError}${description ? `: ${description}` : ""}`;
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(callbackPage("Authorization failed", message));
        settle(false, new Error(`GitHub authorization failed: ${redact(message)}`));
        return;
      }
      const code = url.searchParams.get("code");
      if (typeof code !== "string" || code === "") {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(callbackPage("Authorization failed", "GitHub returned no authorization code."));
        settle(false, new Error("GitHub authorization failed: callback carried no authorization code"));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(callbackPage("Winch authorized", "You can close this window and return to the terminal."));
      settle(true, code);
    });

    const timer = setTimeout(() => {
      const err = new Error("GitHub login timed out waiting for the browser callback");
      try { server.close(); } catch {}
      settle(false, err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    server.once("error", (err) => {
      clearTimeout(timer);
      rejectStart(err);
    });
    server.listen(port, host, () => {
      const address = server.address();
      resolveStart({
        server,
        port: typeof address === "object" && address ? address.port : port,
        result,
        close: () => new Promise((resolve) => {
          clearTimeout(timer);
          if (!server.listening) { resolve(); return; }
          server.close(() => resolve());
        }),
      });
    });
  });
}

export async function exchangeCode({
  fetchImpl = fetch,
  clientId,
  clientSecret,
  code,
  redirectUri,
  version = "0.0.0",
  timeoutMs = 15_000,
} = {}) {
  const body = JSON.stringify({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
  });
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
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    throw new Error(`GitHub token exchange failed: ${redact(err?.message ?? err, [clientSecret, code])}`);
  }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const detail = data?.error_description || data?.error || text || `HTTP ${res.status}`;
    throw new Error(`GitHub token exchange failed: ${redact(detail, [clientSecret, code])}`);
  }
  if (data?.error) {
    const detail = data.error_description ? `${data.error}: ${data.error_description}` : data.error;
    throw new Error(`GitHub token exchange failed: ${redact(detail, [clientSecret, code])}`);
  }
  const token = data?.access_token;
  if (typeof token !== "string" || token === "") {
    throw new Error("GitHub token exchange failed: provider returned no access_token");
  }
  return { token, scope: data.scope ?? null, tokenType: data.token_type ?? null };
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

export async function runLoginFlow({
  store,
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  version = "0.0.0",
  fetchImpl = fetch,
  openBrowser = defaultOpenBrowser,
  noOpen = false,
  timeoutMs = 300_000,
  at = Date.now,
  logger,
} = {}) {
  const keyInfo = parseTokenKey(env);
  if (!keyInfo.ok) throw new Error(`plugin disabled: ${keyInfo.reason}`);
  const { clientId, clientSecret } = parseClientCredentials(env);
  const redirect = resolveRedirectUri(env);
  const state = crypto.randomBytes(32).toString("base64url");
  let listener;
  try {
    listener = await listenForCallback({
      host: redirect.bindHost,
      port: redirect.port,
      path: redirect.path,
      state,
      timeoutMs,
    });
  } catch (err) {
    throw new Error(`github: cannot bind callback listener at ${redirect.bindHost}:${redirect.port}: ${err?.message ?? err}`);
  }
  try {
    const url = authorizeUrl({ clientId, redirectUri: redirect.uri, state });
    stdout.write(`Open this URL to authorize winch with GitHub:\n${url}\n`);
    if (!noOpen) {
      try {
        await openBrowser(url);
      } catch (err) {
        stderr.write(`github: could not open a browser automatically (${redact(err?.message ?? err, [clientSecret])}); open the URL above manually.\n`);
      }
    }
    const code = await listener.result;
    const exchanged = await exchangeCode({
      fetchImpl, clientId, clientSecret, code, redirectUri: redirect.uri, version,
    });
    let accountLogin = null;
    try {
      accountLogin = await fetchAccountLogin({ fetchImpl, token: exchanged.token, version });
    } catch (err) {
      logger?.warn?.(`winch: GitHub account lookup failed; token stored without account login`);
      stderr.write(`github: account lookup failed; token stored without account name (${redact(err?.message ?? err, [exchanged.token, clientSecret, code])}).\n`);
    }
    writeTokenRow(store, { token: exchanged.token, accountLogin, keyInfo, at: at() });
    stdout.write(
      accountLogin
        ? `Logged in to GitHub as ${accountLogin}.\n`
        : "Logged in to GitHub; account name unavailable.\n"
    );
    return { connected: true, accountLogin };
  } finally {
    try { await listener.close(); } catch {}
  }
}
