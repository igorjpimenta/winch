import { toEventMessage } from "../dispatch/envelope.js";
import { rawHeaderValues } from "./access.js";

function cursorFromRaw(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

function safeStats(db, sql) {
  try {
    return db.prepare(sql).get() ?? {};
  } catch {
    return {};
  }
}

function dataVersion(db) {
  try {
    const row = db.prepare("PRAGMA data_version").get();
    return row?.data_version ?? 0;
  } catch {
    return 0;
  }
}

export function createOperatorStream({
  store,
  logger,
  heartbeatMs = 15000,
  replayCap = 5000,
  changeIntervalMs = 500,
  catchupMs = 200,
  slowClientBytes = 256 * 1024,
} = {}) {
  const clients = new Set();
  let closed = false;
  let lastBroadcastId = store.event.lastEventId();

  function writeFrame(client, frame) {
    if (client.closed) return false;
    const res = client.res;
    if (res.writableEnded || res.destroyed) {
      closeClient(client);
      return false;
    }
    const buffered = Math.max(res.writableLength ?? 0, res.socket?.writableLength ?? 0);
    if (buffered > slowClientBytes) {
      logger?.warn?.(`winch: closing slow operator SSE client (buffered ${buffered} bytes)`);
      closeClient(client, true);
      return false;
    }
    try {
      res.write(frame);
      return true;
    } catch {
      closeClient(client, true);
      return false;
    }
  }

  function closeClient(client, destroy = false) {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    const res = client.res;
    try {
      if (destroy) res.destroy();
      else res.end();
    } catch { /* already closed */ }
  }

  function broadcastItem(id, message) {
    if (closed) return;
    const frame = `id: ${id}\nevent: item\ndata: ${JSON.stringify(message)}\n\n`;
    for (const client of [...clients]) {
      if (client.cursor >= id) continue;
      if (writeFrame(client, frame)) client.cursor = id;
    }
  }

  function broadcastInvalidate(scopes) {
    if (closed || scopes.length === 0) return;
    const frame = `event: invalidate\ndata: ${JSON.stringify({ scopes })}\n\n`;
    for (const client of [...clients]) {
      writeFrame(client, frame);
    }
  }

  const unsubscribe = store.onEvent((id, _message, row) => {
    if (closed) return;
    if (id <= lastBroadcastId) return;
    lastBroadcastId = id;
    const message = row
      ? toEventMessage(store, row, { includeArtifacts: false })
      : toEventMessage(store, store.event.get(id), { includeArtifacts: false });
    broadcastItem(id, message);
  });

  function dispatchFingerprint() {
    const db = store.db;
    return JSON.stringify({
      dv: dataVersion(db),
      webhooks: safeStats(db, `SELECT COUNT(*) AS n, COALESCE(MAX(updated_at),0) AS m,
        COALESCE(MAX(last_seen_at),0) AS s, COALESCE(MAX(disabled_at),0) AS d,
        COALESCE(SUM(failure_count),0) AS f FROM webhooks`),
      deliveries: safeStats(db, `SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS i,
        COALESCE(MAX(updated_at),0) AS u, COALESCE(MAX(delivered_at),0) AS de,
        COALESCE(MAX(settled_at),0) AS se, COALESCE(MAX(dead_at),0) AS da
        FROM webhook_deliveries`),
      dispatchEvents: safeStats(db, `SELECT COUNT(*) AS n, COALESCE(MAX(created_at),0) AS c,
        COALESCE(MAX(published_at),0) AS p FROM dispatch_events`),
      admissions: safeStats(db, `SELECT COUNT(*) AS n, COALESCE(MAX(created_at),0) AS c,
        COALESCE(MAX(ended_at),0) AS e FROM admission_queue`),
      admissionAttempts: safeStats(db, `SELECT COUNT(*) AS n, COALESCE(MAX(offered_at),0) AS o,
        COALESCE(MAX(accepted_at),0) AS a, COALESCE(MAX(ended_at),0) AS e,
        COALESCE(MAX(lease_until),0) AS l FROM admission_attempts`),
    });
  }

  function activityFingerprint() {
    const db = store.db;
    return JSON.stringify({
      dv: dataVersion(db),
      attempts: safeStats(db, `SELECT COUNT(*) AS n, COALESCE(MAX(claimed_at),0) AS c,
        COALESCE(MAX(heartbeat_at),0) AS h, COALESCE(MAX(ended_at),0) AS e,
        COALESCE(SUM(lease_epoch),0) AS le FROM attempts`),
      usage: safeStats(db, `SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS i,
        COALESCE(MAX(created_at),0) AS c FROM usage_events`),
    });
  }

  let lastDispatch = dispatchFingerprint();
  let lastActivity = activityFingerprint();

  const changeTimer = setInterval(() => {
    if (closed) return;
    try {
      const nextDispatch = dispatchFingerprint();
      const nextActivity = activityFingerprint();
      const scopes = [];
      if (nextDispatch !== lastDispatch) scopes.push("dispatch");
      if (nextActivity !== lastActivity) scopes.push("activity");
      lastDispatch = nextDispatch;
      lastActivity = nextActivity;
      if (scopes.length) broadcastInvalidate(scopes);
    } catch (err) {
      logger?.warn?.(`winch: operator change detector failed: ${err?.message ?? err}`);
    }
  }, changeIntervalMs);
  changeTimer.unref?.();

  const catchupTimer = setInterval(() => {
    if (closed) return;
    try {
      const latest = store.event.lastEventId();
      if (latest <= lastBroadcastId) return;
      const rows = store.event.since(lastBroadcastId, 500);
      for (const row of rows) {
        if (closed) return;
        if (row.id <= lastBroadcastId) continue;
        lastBroadcastId = row.id;
        const message = toEventMessage(store, row, { includeArtifacts: false });
        broadcastItem(row.id, message);
      }
    } catch (err) {
      logger?.warn?.(`winch: operator item catch-up failed: ${err?.message ?? err}`);
    }
  }, catchupMs);
  catchupTimer.unref?.();

  const heartbeatTimer = setInterval(() => {
    if (closed || clients.size === 0) return;
    for (const client of [...clients]) writeFrame(client, ": heartbeat\n\n");
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  function requestedCursor(req, url) {
    const headerValues = rawHeaderValues(req, "last-event-id");
    if (headerValues.length > 0) {
      if (headerValues.length !== 1) return { ok: false };
      return { ok: true, value: cursorFromRaw(headerValues[0]) };
    }
    const sinceValues = url.searchParams.getAll("since");
    if (sinceValues.length > 0) {
      if (sinceValues.length !== 1) return { ok: false };
      return { ok: true, value: cursorFromRaw(sinceValues[0]) };
    }
    return { ok: true, value: null };
  }

  function handle(req, res, url, identity = null) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    try { res.flushHeaders?.(); } catch { /* not supported */ }
    const current = store.event.lastEventId();
    res.write(`event: hello\ndata: ${JSON.stringify({ cursor: current })}\n\n`);

    const parsed = requestedCursor(req, url);
    let requested = current;
    let resetReason = null;
    if (!parsed.ok || (parsed.value === null && parsed.hasValue)) {
      resetReason = "invalid_cursor";
    } else if (parsed.value !== null) {
      requested = parsed.value;
      if (requested > current) resetReason = "cursor_ahead";
    }
    // `parsed.value === null` is either an explicit malformed cursor (handled
    // by requestedCursor returning ok:false) or no cursor supplied (live).
    if (parsed.ok && parsed.value === null) {
      const hadHeader = rawHeaderValues(req, "last-event-id").length > 0;
      const hadSince = url.searchParams.getAll("since").length > 0;
      if (hadHeader || hadSince) resetReason = "invalid_cursor";
    }

    if (!resetReason && requested < current) {
      const rows = store.db.prepare(
        "SELECT * FROM item_events WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT ?"
      ).all(requested, current, replayCap + 1);
      if (rows.length > replayCap) {
        resetReason = "replay_cap";
      } else {
        for (const row of rows) {
          const message = toEventMessage(store, row, { includeArtifacts: false });
          res.write(`id: ${row.id}\nevent: item\ndata: ${JSON.stringify(message)}\n\n`);
        }
      }
    }

    const client = { res, cursor: current, closed: false, identity };
    if (resetReason) {
      res.write(`event: reset\ndata: ${JSON.stringify({ reason: resetReason, cursor: current })}\n\n`);
    }
    clients.add(client);
    res.on("close", () => closeClient(client));
    res.on("error", () => closeClient(client, true));
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(changeTimer);
    clearInterval(catchupTimer);
    clearInterval(heartbeatTimer);
    unsubscribe?.();
    for (const client of [...clients]) closeClient(client);
    clients.clear();
  }

  return {
    handle,
    close,
    clientCount: () => clients.size,
    lastBroadcastId: () => lastBroadcastId,
  };
}
