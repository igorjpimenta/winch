// mcp/http.js — shared Streamable HTTP MCP server.
// Same tools + same identity contract as stdio (src/mcp/stdio.js), different door:
// one TCP socket, many harnesses as HTTP clients instead of one pipe per spawn.
//
// Auth: `Authorization: Bearer <WINCH_BEARER>` checked before any tool runs
// (WINCH_BEARER required; missing/empty refuses to start). Terminate TLS in
// front (reverse proxy / ingress) — the server itself speaks plain HTTP.
// When ~/.winch/profiles.yaml loads, exactly one `X-Winch-Profile-Token`
// header selects a hashed profile token from SQLite and scopes the request to
// that token's single profile; without profiles the bearer is unrestricted and
// the header is ignored for scope with a warning.
// Identity: `X-Winch-Harness: <name>` declares the harness per session and
// must be a usable layer; agent+session still arrive per call via _meta.winch
// (openclaw) or stamped args (opencode) — identical to stdio resolution.
// GET /health is unauthenticated for load-balancer / HEALTHCHECK probes.
// Host/Origin must be loopback, an IP literal, the bound host, or a hostname
// in WINCH_ALLOWED_HOSTS (comma-separated, exact match) for reverse proxies
// that forward the public Host.

import http from "node:http";
import net from "node:net";
import os from "node:os";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4-mini";
import { createToolHandlers } from "../tools/index.js";
import { resolveIdentity, identitySessionKey, assertDeclaration } from "../identity/index.js";
import { VERSION } from "../version.js";
import { toolErrorResult } from "./stdio.js";
import { shapeFromJson as schemaShapeFromJson } from "./schema.js";
import { toMcpResult } from "../tools/shared.js";
import {
  authorizeToolCall,
  fullAccess,
  resolveAccess,
  shouldAskToolCall,
  visibleTools,
} from "../profiles/access.js";
import { createApprovalBroker, processApprovalGate } from "../approvals/runtime.js";
import { newRuntimeId } from "../store/ids.js";
import { createRuntimeToolSurface } from "../tools/tool-surface.js";
import {
  createProfilesManager,
  defaultProfilesPath,
} from "../profiles/index.js";
import { PROFILE_TOKEN_RE as TOKEN_RE } from "../store/mcp-tokens.js";

const FORBIDDEN_CODE = -32003;

// DNS rebinding: reject non-local Host/Origin before auth so a page served
// from an attacker domain cannot drive a loopback server. IP literals and the
// bound host stay allowed so an explicit LAN bind still works.
function headerHostname(raw) {
  if (typeof raw !== "string" || !/^[A-Za-z0-9.\-:[\]]+$/.test(raw)) return null;
  try {
    return new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

// Exact hostnames from WINCH_ALLOWED_HOSTS; ports and trailing dots normalise
// away. Empty unless set, so the allowlist only widens the guard on request.
function allowedHostnames(raw) {
  const hosts = new Set();
  for (const entry of String(raw ?? "").split(",")) {
    const host = headerHostname(entry.trim());
    if (host) hosts.add(host);
  }
  return hosts;
}

function localHostname(hostname, boundHost, { anyIp = true, allowedHosts } = {}) {
  if (!hostname) return false;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname === "127.0.0.1" || hostname === "::1") return true;
  if (allowedHosts?.has(hostname)) return true;
  if (anyIp && net.isIP(hostname)) return true;
  const bound = String(boundHost ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return bound !== "" && bound !== "0.0.0.0" && bound !== "::" && hostname === bound;
}

function localRequest(req, boundHost, allowedHosts) {
  const host = headerHostname(req.headers.host);
  if (!localHostname(host, boundHost, { allowedHosts })) return false;
  const origin = req.headers.origin;
  if (origin === undefined || origin === "") return true;
  if (typeof origin !== "string" || origin === "null") return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return localHostname(
      url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, ""),
      boundHost,
      { anyIp: false, allowedHosts },
    );
  } catch {
    return false;
  }
}

function runtimeBaseUrl(boundHost, port) {
  let hostPart = String(boundHost ?? "127.0.0.1");
  if (hostPart === "0.0.0.0") hostPart = "127.0.0.1";
  else if (hostPart === "::" || hostPart === "[::]") hostPart = "[::1]";
  else if (hostPart.includes(":") && !hostPart.startsWith("[")) hostPart = `[${hostPart}]`;
  return `http://${hostPart}:${port}`;
}

function loopbackRemote(req) {
  const remote = String(req.socket?.remoteAddress ?? "").toLowerCase();
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

function singleHeader(req, name) {
  const raw = req.rawHeaders ?? [];
  const values = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === name) values.push(raw[i + 1]);
  }
  if (values.length === 0) return { present: false, duplicate: false, value: null };
  if (values.length > 1) return { present: true, duplicate: true, value: null };
  return { present: true, duplicate: false, value: values[0] };
}

function tokenEquals(a, b) {
  const ab = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function bearerFromRequest(req, expected) {
  const header = singleHeader(req, "authorization");
  if (!header.present || header.duplicate || typeof header.value !== "string") return null;
  if (header.value.includes(",")) return null;
  const m = header.value.match(/^Bearer\s+([^\s,]+)$/i);
  if (!m) return null;
  if (!tokenEquals(m[1], expected)) return null;
  return m[1];
}

function profileTokenFromRequest(req) {
  const header = singleHeader(req, "x-winch-profile-token");
  if (!header.present) return { ok: false, reason: "missing" };
  if (header.duplicate) return { ok: false, reason: "duplicate" };
  if (typeof header.value !== "string" || Array.isArray(header.value)) {
    return { ok: false, reason: "malformed" };
  }
  if (header.value.includes(",") || !TOKEN_RE.test(header.value)) {
    return { ok: false, reason: "malformed" };
  }
  return { ok: true, token: header.value };
}


function shapeFromJson(schema) {
  const shape = schemaShapeFromJson(schema);
  shape.winch_agent = z.optional(z.string());
  shape.winch_session = z.optional(z.string());
  shape.winch_consumer = z.optional(z.string());
  shape.winch_instance = z.optional(z.string());
  shape._meta = z.optional(z.unknown());
  return shape;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendForbidden(res, body, reason, extra = {}) {
  const id = body && typeof body === "object" && !Array.isArray(body) ? (body.id ?? null) : null;
  sendJson(res, 403, {
    jsonrpc: "2.0",
    id,
    error: {
      code: FORBIDDEN_CODE,
      message: "forbidden",
      data: { reason, ...extra },
    },
  });
}

export async function startMcpHttpServer({
  store,
  port = null,
  host = "127.0.0.1",
  logger,
  env = process.env,
  profilesPath = undefined,
  watchIntervalMs = 1000,
} = {}) {
  const expectedBearer = typeof env?.WINCH_BEARER === "string" ? env.WINCH_BEARER : "";
  if (expectedBearer.trim() === "") {
    throw new Error("winch: serve --mcp http refuses without WINCH_BEARER in the environment.");
  }
  const home = env?.HOME || os.homedir();
  const fixedProfilesPath = profilesPath ?? defaultProfilesPath(home);
  const surface = createRuntimeToolSurface({ capabilities: store.capability?.modules });
  const profiles = createProfilesManager({
    filePath: fixedProfilesPath,
    logger,
    watchIntervalMs,
    surface,
  });
  profiles.start();

  const cfg = store.config ?? {};
  const listenPort = port ?? cfg.mcpHttpPort ?? 38292;
  const allowedHosts = allowedHostnames(process.env.WINCH_ALLOWED_HOSTS);
  const sessions = new Map();
  const { TOOL_DEFS, handle } = createToolHandlers(store, logger);
  const defsByName = new Map(TOOL_DEFS.map((def) => [def.name, def]));
  const serverId = newRuntimeId();
  const runtimeToken = randomBytes(32).toString("hex");
  const approvalBroker = createApprovalBroker();

  async function sessionFor() {
    const server = new Server(
      { name: "winch", version: VERSION },
      { capabilities: { tools: { listChanged: false } } },
    );

    server.setRequestHandler(ListToolsRequestSchema, (request, extra) => {
      const access = extra?.authInfo?.extra?.access ?? fullAccess();
      const tools = visibleTools(access, TOOL_DEFS).map((def) => ({
        name: def.name,
        description: def.description,
        inputSchema: def.inputSchema,
      }));
      return { tools, cacheScope: "private" };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const name = request.params?.name;
      const auth = extra?.authInfo?.extra ?? {};
      const access = auth.access ?? fullAccess();
      const def = defsByName.get(name);
      if (!def) {
        throw new McpError(ErrorCode.InvalidParams, `unknown tool: ${name}`);
      }
      const toolArgs = request.params?.arguments ?? {};
      const verdict = authorizeToolCall(access, def, toolArgs);
      if (!verdict.ok) {
        throw new McpError(FORBIDDEN_CODE, "forbidden", {
          reason: verdict.reason,
          ...(verdict.arg ? { arg: verdict.arg } : {}),
          ...(verdict.extra ?? {}),
        });
      }
      let args;
      try {
        const parsed = await z.object(shapeFromJson(def.inputSchema)).safeParseAsync(request.params?.arguments ?? {});
        if (!parsed.success) {
          const msg = parsed.error?.message ?? String(parsed.error);
          return toolErrorResult(new Error(`Invalid arguments for tool ${name}: ${msg}`));
        }
        args = parsed.data;
      } catch (err) {
        return toolErrorResult(err);
      }
      try {
        const base = auth.base;
        const identity = resolveIdentity({ meta: extra?._meta, args, base });
        logger?.info?.(`winch: ${name} from ${identitySessionKey(identity)}`);
        if (shouldAskToolCall(access, def, args)) {
          const gate = await processApprovalGate({
            store,
            broker: approvalBroker,
            serverId,
            toolName: name,
            args,
            origin: {
              harness: identity.harness,
              agent: identity.agent,
              session: identity.session,
            },
            signal: auth.abortSignal ?? extra?.signal ?? null,
          });
          if (gate.action === "reject") return gate.result;
        }
        const res = await handle(name, args, identity, extra?._meta, access);
        return toMcpResult(res);
      } catch (err) {
        if (err instanceof McpError) throw err;
        return toolErrorResult(err);
      }
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => sessions.set(id, { server, transport }),
    });
    transport.onclose = () => {
      for (const [id, entry] of sessions) {
        if (entry.transport === transport) sessions.delete(id);
      }
    };
    await server.connect(transport);
    return { server, transport };
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/internal/approvals/notify") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        if (!loopbackRemote(req) || !localRequest(req, host)) {
          sendJson(res, 403, { error: "forbidden: loopback only" });
          return;
        }
        const runtimeBearer = bearerFromRequest(req, runtimeToken);
        if (!runtimeBearer) {
          sendJson(res, 401, { error: "unauthorized: bad or missing runtime bearer" });
          return;
        }
        let notifyBody;
        try {
          notifyBody = await readBody(req);
        } catch {
          sendJson(res, 400, { error: "invalid json" });
          return;
        }
        const approvalId = notifyBody && typeof notifyBody === "object" && !Array.isArray(notifyBody)
          && typeof notifyBody.approvalId === "string" && notifyBody.approvalId.trim() !== ""
          ? notifyBody.approvalId
          : null;
        if (!approvalId) {
          sendJson(res, 400, { error: "approvalId is required" });
          return;
        }
        const outcome = approvalBroker.notify(approvalId);
        sendJson(res, 200, { ok: true, ...outcome });
        return;
      }
      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("winch mcp-http: POST /mcp only\n");
        return;
      }
      if (!localRequest(req, host, allowedHosts)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden: non-local Host/Origin" }));
        return;
      }
      const token = bearerFromRequest(req, expectedBearer);
      if (!token) {
        sendJson(res, 401, { error: "unauthorized: bad or missing bearer" });
        return;
      }
      const harness = req.headers["x-winch-harness"];
      let base;
      try {
        base = assertDeclaration({ harness: Array.isArray(harness) ? harness[0] : harness });
      } catch {
        sendJson(res, 400, { error: "missing or reserved X-Winch-Harness" });
        return;
      }
      let body;
      if (req.method === "POST") body = await readBody(req);

      const snapshot = profiles.current;
      let access;
      if (snapshot) {
        const parsedHeader = profileTokenFromRequest(req);
        if (!parsedHeader.ok) {
          sendJson(res, 401, {
            error: `unauthorized: ${parsedHeader.reason} X-Winch-Profile-Token`,
          });
          return;
        }
        const row = store.mcpToken.findByToken(parsedHeader.token);
        if (!row) {
          sendJson(res, 401, { error: "unauthorized: invalid or revoked profile token" });
          return;
        }
        access = resolveAccess(snapshot, row.profile);
      } else {
        const ignored = singleHeader(req, "x-winch-profile-token");
        if (ignored.present) {
          logger?.warn?.(
            `winch: ignoring X-Winch-Profile-Token because no profiles file is loaded (${fixedProfilesPath})`,
          );
        }
        access = resolveAccess(null, null);
      }

      if (access.profileNotFound) {
        if (req.method === "POST") sendForbidden(res, body, "profile_not_found");
        else sendJson(res, 403, { error: "forbidden: profile_not_found" });
        return;
      }

      if (req.method === "POST" && body && typeof body === "object" && !Array.isArray(body)) {
        if (body.method === "tools/call") {
          const toolName = body.params?.name;
          const def = defsByName.get(toolName);
          if (def) {
            const toolArgs = body.params?.arguments ?? {};
            const verdict = authorizeToolCall(access, def, toolArgs);
            if (!verdict.ok) {
              const extra = {};
              if (verdict.arg) extra.arg = verdict.arg;
              if (verdict.extra) Object.assign(extra, verdict.extra);
              sendForbidden(res, body, verdict.reason, extra);
              return;
            }
          }
        }
      }

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abortController.abort("client_disconnected");
      });
      req.on("aborted", () => abortController.abort("request_aborted"));
      req.auth = {
        token,
        clientId: access.profileName ?? "full",
        scopes: [],
        extra: { access, base, profilesPath: fixedProfilesPath, abortSignal: abortController.signal },
      };
      const sid = req.headers["mcp-session-id"];
      const session = typeof sid === "string" && sessions.has(sid)
        ? sessions.get(sid)
        : await sessionFor();
      const { transport } = session;
      await transport.handleRequest(req, res, body);
    } catch (err) {
      logger?.warn?.(`winch: mcp-http request failed: ${err?.message ?? err}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal error" });
      }
    }
  });

  return new Promise((resolve, reject) => {
    httpServer.once("error", (err) => {
      profiles.close();
      reject(err);
    });
    httpServer.listen(listenPort, host, () => {
      const actualPort = httpServer.address().port;
      try {
        store.runtimeEndpoint.upsert({
          id: serverId,
          baseUrl: runtimeBaseUrl(host, actualPort),
          token: runtimeToken,
          pid: process.pid,
          startedAt: Date.now(),
        });
      } catch (err) {
        logger?.warn?.(`winch: failed to register MCP runtime endpoint: ${err?.message ?? err}`);
      }
      const loaded = profiles.current ? `${profiles.current.profileNames.length} profiles loaded` : "unrestricted (no profiles file)";
      logger?.info?.(
        `winch: mcp-http on http://${host}:${actualPort}/mcp (Streamable HTTP; WINCH_BEARER auth; ${loaded})`,
      );
      resolve({
        port: actualPort,
        host,
        profiles,
        runtimeId: serverId,
        close: () => new Promise((res) => {
          try { store.runtimeEndpoint.remove(serverId); } catch {}
          approvalBroker.close();
          profiles.close();
          httpServer.close(() => res());
          if (typeof httpServer.closeAllConnections === "function") httpServer.closeAllConnections();
        }),
      });
    });
  });
}
