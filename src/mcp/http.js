// mcp/http.js — shared Streamable HTTP MCP server.
// Same tools + same identity contract as stdio (src/mcp/stdio.js), different door:
// one TCP socket, many harnesses as HTTP clients instead of one pipe per spawn.
// Ships as a portable container image; runs anywhere (VPS, compose, k8s) —
// no cloud-specific APIs.
//
// Auth: `Authorization: Bearer <WINCH_BEARER>` checked before any tool runs
// (WINCH_BEARER required; missing/empty refuses to start). Terminate TLS in
// front (reverse proxy / ingress) — the server itself speaks plain HTTP.
// Identity: `X-Winch-Harness: <name>` declares the harness per session and
// must be a usable layer; agent+session still arrive per call via _meta.winch
// (openclaw) or stamped args (opencode) — identical to stdio resolution.
// GET /health is unauthenticated for load-balancer / HEALTHCHECK probes.
// Host/Origin must be loopback, an IP literal, the bound host, or a hostname
// in WINCH_ALLOWED_HOSTS (comma-separated, exact match) for reverse proxies
// that forward the public Host.

import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4-mini";
import { createToolHandlers } from "../tools/index.js";
import { resolveIdentity, identitySessionKey, assertDeclaration } from "../identity/index.js";
import { VERSION } from "../version.js";
import { toolErrorResult } from "./stdio.js";
import { shapeFromJson as schemaShapeFromJson } from "./schema.js";
import { toMcpResult } from "../tools/shared.js";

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

// A session is per MCP session id: a fresh client gets its own server and
// transport pair, tracked on `sessions` until the transport closes.
async function sessionFor({ store, logger, sessions, req, base }) {
  const sid = req.headers["mcp-session-id"];
  if (typeof sid === "string" && sessions.has(sid)) return sessions.get(sid);
  const server = new McpServer({ name: "winch", version: VERSION });
  registerSessionTools({ server, store, logger, base });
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

// Every backlog tool is registered with the same call wrapper: identity is
// resolved per call and unexpected failures become tool-error results.
function registerSessionTools({ server, store, logger, base }) {
  const { TOOL_DEFS, handle } = createToolHandlers(store, logger);
  for (const def of TOOL_DEFS) {
    server.registerTool(
      def.name,
      { description: def.description, inputSchema: z.object(shapeFromJson(def.inputSchema)) },
      async (args, extra) => {
        try {
          const identity = resolveIdentity({ meta: extra?._meta, args, base });
          logger?.info?.(`winch: ${def.name} from ${identitySessionKey(identity)}`);
          const res = await handle(def.name, args, identity, extra?._meta);
          return toMcpResult(res);
        } catch (err) {
          return toolErrorResult(err);
        }
      }
    );
  }
}

// /health is unauthenticated for load-balancer probes; anything that is not
// /mcp gets a 404. Returns true when the request has been answered.
function replyHealthOr404(req, res) {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }
  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("winch mcp-http: POST /mcp only\n");
    return true;
  }
  return false;
}

// The local Host/Origin guard and the bearer check reply 403/401 themselves.
// Returns true when the request has been rejected.
function rejectGuardedRequest(req, res, { bearer, host, allowedHosts }) {
  if (!localRequest(req, host, allowedHosts)) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "forbidden: non-local Host/Origin" }));
    return true;
  }
  const auth = req.headers.authorization ?? "";
  if (auth !== `Bearer ${bearer}`) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized: bad or missing bearer" }));
    return true;
  }
  return false;
}

// X-Winch-Harness declares the harness per session; a missing or reserved
// value is answered 400. Returns null after replying.
function declaredBaseFromRequest(req, res) {
  const harness = req.headers["x-winch-harness"];
  try {
    return assertDeclaration({ harness: Array.isArray(harness) ? harness[0] : harness });
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "missing or reserved X-Winch-Harness" }));
    return null;
  }
}

// One request: health probe, then the local-host/Origin guard, then bearer
// auth, then the MCP transport — everything else is a 4xx/5xx JSON reply.
async function handleRequest({ req, res, store, logger, sessions, bearer, host, allowedHosts }) {
  try {
    if (replyHealthOr404(req, res)) return;
    if (rejectGuardedRequest(req, res, { bearer, host, allowedHosts })) return;
    const base = declaredBaseFromRequest(req, res);
    if (!base) return;
    const { transport } = await sessionFor({ store, logger, sessions, req, base });
    let body;
    if (req.method === "POST") body = await readBody(req);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    logger?.warn?.(`winch: mcp-http request failed: ${err?.message ?? err}`);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "internal error" }));
    }
  }
}

export async function startMcpHttpServer({ store, port = null, host = "127.0.0.1", logger } = {}) {
  const bearer = process.env.WINCH_BEARER;
  if (!bearer || bearer.trim() === "") {
    throw new Error("winch: serve --mcp http refuses without WINCH_BEARER (local, but with auth). Set a bearer token in the environment.");
  }
  const cfg = store.config ?? {};
  const listenPort = port ?? cfg.mcpHttpPort ?? 38292;
  const allowedHosts = allowedHostnames(process.env.WINCH_ALLOWED_HOSTS);
  const sessions = new Map();

  const httpServer = http.createServer((req, res) => {
    return handleRequest({ req, res, store, logger, sessions, bearer, host, allowedHosts });
  });

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(listenPort, host, () => {
      logger?.info?.(`winch: mcp-http on http://${host}:${httpServer.address().port}/mcp (Streamable HTTP; bearer + X-Winch-Harness)`);
      resolve({
        port: httpServer.address().port,
        host,
        close: () => new Promise((res) => httpServer.close(() => res())),
      });
    });
  });
}
