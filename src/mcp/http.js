// mcp/http.js — shared Streamable HTTP MCP server.
// Same tools + same identity contract as stdio (src/mcp/stdio.js), different door:
// one TCP socket, many harnesses as HTTP clients instead of one pipe per spawn.
// Ships as a portable container image; runs anywhere (VPS, compose, k8s) —
// no cloud-specific APIs.
//
// Auth: `Authorization: Bearer <token>` is looked up per request in the
// configured bearers (WINCH_BEARERS map, plus legacy WINCH_BEARER as an
// operator token). The request's authorization selects the capability profile;
// tools/list filters by that grant per request, never by connection state.
// `X-Winch-Harness` declares the harness per request and must be a usable
// layer; agent+session still arrive per call via _meta.winch (openclaw) or
// stamped args (opencode) — identical to stdio resolution.
// GET /health is unauthenticated for load-balancer / HEALTHCHECK probes.

import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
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
import { toMcpResult } from "../tools/shared.js";
import {
  bearerFromHeader,
  effectiveGrant,
  FULL_GRANT,
  grantAllowsTool,
  grantFromEntry,
  lookupBearer,
  parseBearerConfig,
} from "../capabilities/grants.js";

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

function localHostname(hostname, boundHost, { anyIp = true } = {}) {
  if (!hostname) return false;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname === "127.0.0.1" || hostname === "::1") return true;
  if (anyIp && net.isIP(hostname)) return true;
  const bound = String(boundHost ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return bound !== "" && bound !== "0.0.0.0" && bound !== "::" && hostname === bound;
}

function localRequest(req, boundHost) {
  const host = headerHostname(req.headers.host);
  if (!localHostname(host, boundHost)) return false;
  const origin = req.headers.origin;
  if (origin === undefined || origin === "") return true;
  if (typeof origin !== "string" || origin === "null") return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return localHostname(
      url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, ""),
      boundHost,
      { anyIp: false },
    );
  } catch {
    return false;
  }
}

function fieldFromJson(schema) {
  if (!schema || typeof schema !== "object") return z.unknown();
  if (schema.enum && Array.isArray(schema.enum)) return z.enum(schema.enum);
  if (schema.type === "string") return z.string();
  if (schema.type === "integer" || schema.type === "number") return z.number();
  if (schema.type === "boolean") return z.boolean();
  if (schema.type === "array") return z.array(fieldFromJson(schema.items));
  if (schema.type === "object") return z.object(shapeFromJson(schema));
  return z.unknown();
}

function shapeFromJson(schema) {
  const shape = {};
  const required = new Set(schema.required ?? []);
  for (const [key, sub] of Object.entries(schema.properties ?? {})) {
    const field = fieldFromJson(sub);
    shape[key] = required.has(key) ? field : z.optional(field);
  }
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

export async function startMcpHttpServer({
  store,
  port = null,
  host = "127.0.0.1",
  logger,
  env = process.env,
  bearerConfig: providedBearers,
} = {}) {
  const bearerConfig = providedBearers ?? parseBearerConfig({ env });
  if (!bearerConfig || !bearerConfig.tokens || bearerConfig.tokens.size === 0) {
    throw new Error("winch: serve --mcp http refuses without WINCH_BEARER or WINCH_BEARERS in the environment.");
  }
  const cfg = store.config ?? {};
  const listenPort = port ?? cfg.mcpHttpPort ?? 38292;
  const sessions = new Map();
  const { TOOL_DEFS, handle } = createToolHandlers(store, logger);
  const defsByName = new Map(TOOL_DEFS.map((def) => [def.name, def]));

  async function sessionFor() {
    const server = new Server(
      { name: "winch", version: VERSION },
      { capabilities: { tools: { listChanged: false } } },
    );

    server.setRequestHandler(ListToolsRequestSchema, (request, extra) => {
      const grant = extra?.authInfo?.extra?.grant ?? FULL_GRANT;
      const tools = TOOL_DEFS
        .filter((def) => grantAllowsTool(grant, def.name))
        .map((def) => ({
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema,
        }));
      return { tools, cacheScope: "private" };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const name = request.params?.name;
      const auth = extra?.authInfo?.extra ?? {};
      const baseGrant = auth.grant ?? FULL_GRANT;
      // A hidden tool is rejected before its arguments are parsed, and it
      // answers unknown rather than confirming that the name exists.
      const def = defsByName.get(name);
      if (!def || !grantAllowsTool(baseGrant, name)) {
        throw new McpError(ErrorCode.InvalidParams, `unknown tool: ${name}`);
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
        const grant = effectiveGrant(baseGrant, auth.entry, identity.agent, bearerConfig.agentProfiles);
        if (!grantAllowsTool(grant, name)) {
          throw new McpError(ErrorCode.InvalidParams, `unknown tool: ${name}`);
        }
        logger?.info?.(`winch: ${name} from ${identitySessionKey(identity)}`);
        const res = await handle(name, args, identity, extra?._meta, grant);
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
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("winch mcp-http: POST /mcp only\n");
        return;
      }
      if (!localRequest(req, host)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden: non-local Host/Origin" }));
        return;
      }
      const token = bearerFromHeader(req.headers.authorization ?? "");
      const entry = lookupBearer(bearerConfig, token);
      if (!entry) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized: bad or missing bearer" }));
        return;
      }
      const harness = req.headers["x-winch-harness"];
      let base;
      try {
        base = assertDeclaration({ harness: Array.isArray(harness) ? harness[0] : harness });
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing or reserved X-Winch-Harness" }));
        return;
      }
      const grant = grantFromEntry(entry);
      // The SDK forwards req.auth into each request handler as extra.authInfo;
      // the handler derives the visible tools from this request's grant.
      req.auth = {
        token,
        clientId: entry.profile,
        scopes: [],
        extra: { grant, entry, base },
      };
      const sid = req.headers["mcp-session-id"];
      const session = typeof sid === "string" && sessions.has(sid)
        ? sessions.get(sid)
        : await sessionFor();
      const { transport } = session;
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
  });

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(listenPort, host, () => {
      const profiles = [...new Set([...bearerConfig.tokens.values()].map((e) => e.profile))].sort();
      logger?.info?.(`winch: mcp-http on http://${host}:${httpServer.address().port}/mcp (Streamable HTTP; ${bearerConfig.tokens.size} bearer${bearerConfig.tokens.size === 1 ? "" : "s"}: ${profiles.join(", ")})`);
      resolve({
        port: httpServer.address().port,
        host,
        close: () => new Promise((res) => httpServer.close(() => res())),
      });
    });
  });
}
