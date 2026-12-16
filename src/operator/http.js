import { randomUUID } from "node:crypto";
import { checkOperatorAccess } from "./access.js";
import { createOperatorActions, recordActionAuditFailure } from "./actions.js";
import { operatorError } from "./errors.js";
import { createOperatorStream } from "./stream.js";
import {
  buildActivity,
  buildBacklog,
  buildCapabilities,
  buildDispatch,
  buildEvents,
  buildQueues,
  searchItems,
} from "./views.js";

function sendJson(res, status, payload, headers = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function errorResponse(res, err) {
  const e = err?.name === "OperatorError"
    ? err
    : operatorError(500, "internal_error", "internal error");
  const extra = e.extra && typeof e.extra === "object" ? e.extra : {};
  const headers = {};
  if (extra.allow) headers.allow = extra.allow;
  sendJson(res, e.status, { error: { code: e.code, message: e.message, ...extra } }, headers);
}

function methodNotAllowed(method) {
  return operatorError(405, "method_not_allowed", `method not allowed; use ${method}`, { allow: method });
}

function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(operatorError(400, "invalid_body", "request body is too large"));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        reject(operatorError(400, "invalid_body", "request body must be a JSON object"));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        reject(operatorError(400, "invalid_body", "request body is not valid JSON"));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        reject(operatorError(400, "invalid_body", "request body must be a JSON object"));
        return;
      }
      resolve(parsed);
    });
    req.on("error", () => reject(operatorError(400, "invalid_body", "could not read request body")));
  });
}

function decodeAction(raw) {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function queryValue(url, name) {
  return url.searchParams.has(name) ? url.searchParams.get(name) : null;
}

export function createOperatorServer({
  store,
  logger,
  env = process.env,
  boundHost,
  actionOptions = {},
  streamOptions = {},
} = {}) {
  const actions = createOperatorActions({ store, logger, env, ...actionOptions });
  const stream = createOperatorStream({ store, logger, ...streamOptions });

  const readRoutes = {
    "/operator/backlog": (url) => buildBacklog(store, {
      epicId: queryValue(url, "epicId") || null,
    }),
    "/operator/queues": (url) => buildQueues(store, {
      limit: queryValue(url, "limit"),
    }),
    "/operator/dispatch": (url) => buildDispatch(store, {
      deliveryLimit: queryValue(url, "deliveryLimit"),
    }),
    "/operator/activity": (url) => buildActivity(store, {
      usageLimit: queryValue(url, "usageLimit"),
      attemptLimit: queryValue(url, "attemptLimit"),
    }),
    "/operator/search": (url) => searchItems(store, {
      q: queryValue(url, "q"),
      limit: queryValue(url, "limit"),
    }),
    "/operator/events": (url) => buildEvents(store, {
      since: queryValue(url, "since"),
      limit: queryValue(url, "limit"),
    }),
    "/operator/capabilities": () => buildCapabilities(store),
  };

  async function handle(req, res, url) {
    const pathname = url.pathname;
    const actionMatch = /^\/operator\/actions\/([^/]+)$/.exec(pathname);
    const actionName = actionMatch ? decodeAction(actionMatch[1]) : null;
    const isActionPost = req.method === "POST" && actionName !== null;
    const requestId = randomUUID();
    const startedAt = Date.now();
    let actor = null;
    let agent = null;
    let session = null;
    let auditArgs = null;

    try {
      const identity = checkOperatorAccess(req, { env, boundHost });
      actor = identity.actor;
      agent = identity.agent;
      session = identity.session;

      if (pathname === "/operator/stream") {
        if (req.method !== "GET") throw methodNotAllowed("GET");
        stream.handle(req, res, url, identity);
        return;
      }

      if (Object.hasOwn(readRoutes, pathname)) {
        if (req.method !== "GET") throw methodNotAllowed("GET");
        sendJson(res, 200, readRoutes[pathname](url));
        return;
      }

      if (pathname.startsWith("/operator/actions/")) {
        if (actionName === null) throw operatorError(404, "not_found", "unknown operator action route");
        if (req.method !== "POST") throw methodNotAllowed("POST");
        const body = await readJsonBody(req);
        auditArgs = body;
        const result = await actions.run(actionName, body, { requestId, actor, agent, session });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      throw operatorError(404, "not_found", "unknown operator route");
    } catch (err) {
      const e = err?.name === "OperatorError"
        ? err
        : operatorError(500, "internal_error", "internal error");
      if (err?.name !== "OperatorError") {
        logger?.error?.(`winch: operator request failed: ${err?.stack ?? err?.message ?? err}`);
      }
      if (isActionPost && !e.audited) {
        recordActionAuditFailure({
          store,
          logger,
          env,
          action: actionName,
          requestId,
          actor,
          agent,
          session,
          args: auditArgs,
          status: e.status,
          code: e.code,
          message: e.message,
          durationMs: Date.now() - startedAt,
        });
        e.audited = true;
      }
      if (res.headersSent) {
        try { res.end(); } catch { /* closed */ }
        return;
      }
      errorResponse(res, e);
    }
  }

  return {
    handle,
    close: () => stream.close(),
    actions,
    stream,
  };
}
