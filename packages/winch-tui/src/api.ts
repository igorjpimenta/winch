export class OperatorApiError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  body: unknown;

  constructor({ status = 0, code = "internal_error", message = "request failed", extra = {}, body = null }: {
    status?: number;
    code?: string;
    message?: string;
    extra?: Record<string, unknown>;
    body?: unknown;
  } = {}) {
    super(message);
    this.name = "OperatorApiError";
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.body = body;
  }
}

export interface ApiConfig {
  baseUrl: string;
  token: string;
  agent: string;
  session: string;
  fetchImpl?: typeof fetch;
}

function buildUrl(baseUrl: string, path: string, query?: Record<string, string | number | null | undefined>) {
  const base = String(baseUrl ?? "").replace(/\/+$/, "");
  let url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  if (query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === null || value === undefined) continue;
      params.set(key, String(value));
    }
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  }
  return url;
}

function errorFromResponse(status: number, body: unknown) {
  let code = status === 401 ? "unauthorized" : status === 403 ? "forbidden" : `http_${status}`;
  let message = `request failed with HTTP ${status}`;
  let extra: Record<string, unknown> = {};
  if (body && typeof body === "object" && "error" in body) {
    const err = (body as { error?: Record<string, unknown> }).error;
    if (err && typeof err === "object") {
      if (typeof err.code === "string" && err.code) code = err.code;
      if (typeof err.message === "string" && err.message) message = err.message;
      const { code: _code, message: _message, ...rest } = err;
      extra = rest as Record<string, unknown>;
    }
  }
  return new OperatorApiError({ status, code, message, extra, body });
}

function parseBody(text: string) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

export function createApiClient(config: ApiConfig) {
  const { baseUrl, token, agent, session } = config;
  const fetchImpl = config.fetchImpl ?? fetch;

  function headers(extra: Record<string, string> = {}) {
    if (!session || !agent) throw new OperatorApiError({ status: 400, code: "invalid_identity", message: "agent and session headers are required" });
    return {
      authorization: `Bearer ${token}`,
      "x-winch-operator-agent": agent,
      "x-winch-operator-session": session,
      ...extra,
    };
  }

  async function requestJson(method: string, path: string, opts: { query?: Record<string, string | number | null | undefined>; body?: unknown; signal?: AbortSignal } = {}) {
    const url = buildUrl(baseUrl, path, opts.query);
    const h = headers(opts.body !== undefined ? { "content-type": "application/json", accept: "application/json" } : { accept: "application/json" });
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: h,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: opts.signal,
      });
    } catch (err) {
      if (err?.name === "AbortError") {
        throw new OperatorApiError({ status: 0, code: "aborted", message: "request aborted" });
      }
      throw new OperatorApiError({
        status: 0,
        code: "network_error",
        message: `cannot reach winch at ${baseUrl}: ${err?.message ?? err}`,
      });
    }
    const text = await response.text();
    const parsed = parseBody(text);
    if (!response.ok) throw errorFromResponse(response.status, parsed);
    return parsed;
  }

  async function openStream(opts: { since?: number; lastEventId?: number | string | null; signal?: AbortSignal } = {}) {
    const query: Record<string, string | number | null | undefined> = {};
    if (opts.since !== undefined && opts.since !== null) query.since = opts.since;
    const url = buildUrl(baseUrl, "/operator/stream", query);
    const extra: Record<string, string> = { accept: "text/event-stream" };
    if (opts.lastEventId !== undefined && opts.lastEventId !== null) {
      extra["last-event-id"] = String(opts.lastEventId);
    }
    const h = headers(extra);
    let response;
    try {
      response = await fetchImpl(url, { method: "GET", headers: h, signal: opts.signal });
    } catch (err) {
      if (err?.name === "AbortError") {
        throw new OperatorApiError({ status: 0, code: "aborted", message: "stream aborted" });
      }
      throw new OperatorApiError({
        status: 0,
        code: "network_error",
        message: `cannot reach winch at ${baseUrl}: ${err?.message ?? err}`,
      });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw errorFromResponse(response.status, parseBody(text));
    }
    return response;
  }

  return {
    baseUrl,
    token,
    agent,
    session,
    headers,
    requestJson,
    openStream,
    getQueues: (limit = 20) => requestJson("GET", "/operator/queues", { query: { limit } }),
    getBacklog: (epicId = null) => requestJson("GET", "/operator/backlog", { query: epicId ? { epicId } : undefined }),
    getDispatch: (deliveryLimit = 100) => requestJson("GET", "/operator/dispatch", { query: { deliveryLimit } }),
    getActivity: (usageLimit = 200, attemptLimit = 200) => requestJson("GET", "/operator/activity", { query: { usageLimit, attemptLimit } }),
    getEvents: (since = 0, limit = 200) => requestJson("GET", "/operator/events", { query: { since, limit } }),
    getCapabilities: () => requestJson("GET", "/operator/capabilities"),
    search: (q: string, limit = 20, opts: { signal?: AbortSignal } = {}) => requestJson("GET", "/operator/search", { query: { q, limit }, signal: opts.signal }),
    postAction: (action: string, body: unknown) => requestJson("POST", `/operator/actions/${encodeURIComponent(action)}`, { body }),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
