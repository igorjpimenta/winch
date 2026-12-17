import { SseParser, type SseFrame } from "./sse.ts";

export type StreamStatus = "connecting" | "live" | "reconnecting" | "degraded" | "stopped";

export interface StreamState {
  status: StreamStatus;
  cursor: number;
  serverCursor: number;
  lastActivityAt: number;
  lastError: unknown;
}

export interface StreamHandlers {
  onHello?: (payload: { cursor: number }) => void;
  onItem?: (envelope: any, meta: { id: number }) => void;
  onInvalidate?: (scopes: string[]) => void;
  onReset?: (payload: { reason: string; cursor: number }) => void;
  onStatus?: (status: StreamStatus, state: StreamState) => void;
  onError?: (err: unknown) => void;
}

export interface StreamOptions extends StreamHandlers {
  api: {
    openStream(opts: { since?: number; lastEventId?: number | string | null; signal?: AbortSignal }): Promise<Response>;
  };
  initialCursor?: number;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => any;
  cancel?: (handle: any) => void;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  degradedAfterMs?: number;
  seenLimit?: number;
}

export function createOperatorStream(options: StreamOptions) {
  const api = options.api;
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle));
  const backoffMinMs = options.backoffMinMs ?? 500;
  const backoffMaxMs = options.backoffMaxMs ?? 5000;
  const degradedAfterMs = options.degradedAfterMs ?? 30000;
  const seenLimit = options.seenLimit ?? 5000;

  let status: StreamStatus = "connecting";
  let cursor = Number.isFinite(Number(options.initialCursor)) ? Number(options.initialCursor) : 0;
  let serverCursor = cursor;
  let lastActivityAt = now();
  let lastError: unknown = null;
  let started = false;
  let stopped = true;
  let connected = false;
  let attemptController: AbortController | null = null;
  let retryTimer: any = null;
  let degradeTimer: any = null;
  let backoff = backoffMinMs;
  let connecting = false;
  const seen = new Set<number>();
  const seenOrder: number[] = [];

  function state(): StreamState {
    return { status, cursor, serverCursor, lastActivityAt, lastError };
  }

  function setStatus(next: StreamStatus) {
    if (status === next) return;
    status = next;
    options.onStatus?.(status, state());
  }

  function clearTimer(handle: any) {
    if (handle !== null && handle !== undefined) cancel(handle);
    return null;
  }

  function armDegradeTimer() {
    degradeTimer = clearTimer(degradeTimer);
    if (stopped) return;
    degradeTimer = schedule(() => {
      degradeTimer = null;
      if (stopped) return;
      if (request) {
        setStatus("degraded");
        try { request.abort(); } catch { /* already closed */ }
      }
    }, degradedAfterMs);
    if (degradeTimer && typeof degradeTimer.unref === "function") degradeTimer.unref();
  }

  let request: AbortController | null = null;

  function touch() {
    lastActivityAt = now();
    armDegradeTimer();
  }

  function scheduleReconnect() {
    if (stopped || retryTimer !== null) return;
    const delay = backoff;
    backoff = Math.min(backoffMaxMs, backoff * 2);
    if (status === "live" || status === "connecting") setStatus("reconnecting");
    retryTimer = schedule(() => {
      retryTimer = null;
      if (!stopped) void connect();
    }, delay);
    if (retryTimer && typeof retryTimer.unref === "function") retryTimer.unref();
  }

  function markSeen(id: number) {
    if (seen.has(id)) return false;
    seen.add(id);
    seenOrder.push(id);
    while (seenOrder.length > seenLimit) {
      const old = seenOrder.shift();
      if (old !== undefined) seen.delete(old);
    }
    return true;
  }

  function parseFrameData(frame: SseFrame) {
    if (frame.data == null || frame.data === "") return null;
    try { return JSON.parse(frame.data); } catch { return null; }
  }

  function handleFrame(frame: SseFrame, parser: SseParser, decoder: TextDecoder) {
    if (frame.type === "comment") return;
    const payload = parseFrameData(frame);
    const event = frame.event;
    if (event === "hello") {
      const cur = Number(payload?.cursor);
      if (Number.isFinite(cur)) serverCursor = Math.max(serverCursor, cur);
      backoff = backoffMinMs;
      setStatus("live");
      options.onHello?.({ cursor: Number.isFinite(cur) ? cur : serverCursor });
      return;
    }
    if (event === "item") {
      if (!payload || typeof payload !== "object") return;
      let id = Number(frame.id);
      if (!Number.isFinite(id)) id = Number(payload.id);
      if (!Number.isFinite(id)) return;
      cursor = Math.max(cursor, id);
      serverCursor = Math.max(serverCursor, id);
      touch();
      if (!markSeen(id)) return;
      options.onItem?.(payload, { id });
      return;
    }
    if (event === "invalidate") {
      const scopes = Array.isArray(payload?.scopes)
        ? payload.scopes.filter((s: unknown) => s === "dispatch" || s === "activity")
        : [];
      touch();
      options.onInvalidate?.(scopes);
      return;
    }
    if (event === "reset") {
      const reason = typeof payload?.reason === "string" ? payload.reason : "reset";
      const cur = Number(payload?.cursor);
      const nextCursor = Number.isFinite(cur) ? cur : serverCursor;
      cursor = nextCursor;
      serverCursor = Math.max(serverCursor, nextCursor);
      seen.clear();
      seenOrder.length = 0;
      options.onReset?.({ reason, cursor: nextCursor });
    }
  }

  async function connect() {
    if (stopped || connecting) return;
    connecting = true;
    request = new AbortController();
    attemptController = request;
    touch();
    try {
      const res = await api.openStream({
        since: cursor,
        lastEventId: connected ? cursor : undefined,
        signal: request.signal,
      });
      if (stopped) return;
      connected = true;
      const reader = res.body?.getReader?.();
      if (!reader) throw new Error("stream response has no body");
      const decoder = new TextDecoder();
      const parser = new SseParser();
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        const text = decoder.decode(value, { stream: true });
        if (!text) continue;
        lastActivityAt = now();
        armDegradeTimer();
        for (const frame of parser.push(text)) handleFrame(frame, parser, decoder);
      }
      if (!stopped) {
        for (const frame of parser.end()) handleFrame(frame, parser, decoder);
      }
    } catch (err: any) {
      if (stopped) return;
      if (err?.code !== "aborted" && status !== "degraded") {
        lastError = err;
        options.onError?.(err);
      } else if (err?.code !== "aborted") {
        lastError = err;
      }
    } finally {
      connecting = false;
      if (attemptController === request) attemptController = null;
      request = null;
      if (degradeTimer !== null) degradeTimer = clearTimer(degradeTimer);
      if (!stopped) {
        if (status !== "degraded") setStatus(status === "live" || status === "connecting" ? "reconnecting" : status);
        scheduleReconnect();
      }
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      stopped = false;
      void connect();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      retryTimer = clearTimer(retryTimer);
      degradeTimer = clearTimer(degradeTimer);
      try { request?.abort(); } catch { /* already closed */ }
      request = null;
      setStatus("stopped");
    },
    state,
    get cursor() { return cursor; },
    get status() { return status; },
    getState: state,
  };
}

export type OperatorStream = ReturnType<typeof createOperatorStream>;
