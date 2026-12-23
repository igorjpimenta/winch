import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperatorStream } from "../src/stream.ts";

const encoder = new TextEncoder();

async function flush(times = 12) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeClock() {
  let now = 1000;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    schedule(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, ms, at: now + ms, cancelled: false });
      return id;
    },
    cancel(id) {
      const t = timers.get(id);
      if (t) t.cancelled = true;
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (!t.cancelled && t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    pending: () => timers.size,
    timerIds: () => [...timers.keys()],
    entries: () => [...timers.values()],
  };
}

function makeServer() {
  const calls = [];
  const responses = [];
  function openStream(opts) {
    calls.push({ since: opts.since, lastEventId: opts.lastEventId, signal: opts.signal });
    let controller;
    const body = new ReadableStream({
      start(c) { controller = c; },
    });
    const entry = {
      controller,
      response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      push(text) { controller.enqueue(encoder.encode(text)); },
      close() { try { controller.close(); } catch { /* ignore */ } },
      abort() { try { controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })); } catch { /* ignore */ } },
    };
    responses.push(entry);
    opts.signal?.addEventListener("abort", () => entry.abort());
    return Promise.resolve(entry.response);
  }
  return { calls, responses, api: { openStream } };
}

function makeStream(extra = {}) {
  const clock = makeClock();
  const server = makeServer();
  const events = { items: [], invalidates: [], resets: [], hellos: [], statuses: [], errors: [] };
  const stream = createOperatorStream({
    api: server.api,
    initialCursor: 10,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
    onHello: (p) => events.hellos.push(p),
    onItem: (p, meta) => events.items.push({ p, meta }),
    onInvalidate: (s) => events.invalidates.push(s),
    onReset: (p) => events.resets.push(p),
    onStatus: (s, st) => events.statuses.push({ s, cursor: st.cursor, serverCursor: st.serverCursor }),
    onError: (e) => events.errors.push(e),
    ...extra,
  });
  return { clock, server, events, stream };
}

test("stream opens with since cursor, handles hello/item/invalidate and dedupes", async () => {
  const { clock, server, events, stream } = makeStream();
  stream.start();
  await flush();
  assert.equal(server.calls.length, 1);
  assert.equal(server.calls[0].since, 10);
  assert.equal(server.calls[0].lastEventId, undefined);
  server.responses[0].push("event: hello\ndata: {\"cursor\":12}\n\n");
  await flush();
  assert.deepEqual(events.hellos, [{ cursor: 12 }]);
  assert.equal(stream.status, "live");
  assert.equal(stream.state().serverCursor, 12);
  server.responses[0].push("id: 13\nevent: item\ndata: {\"id\":13,\"kind\":\"task.ready\"}\n\n");
  server.responses[0].push("id: 13\nevent: item\ndata: {\"id\":13,\"kind\":\"task.ready\"}\n\n");
  server.responses[0].push("event: invalidate\ndata: {\"scopes\":[\"dispatch\",\"activity\",\"bogus\",5]}\n\n");
  await flush();
  assert.equal(events.items.length, 1);
  assert.equal(events.items[0].meta.id, 13);
  assert.equal(stream.cursor, 13);
  assert.deepEqual(events.invalidates, [["dispatch", "activity"]]);
  stream.stop();
  await flush();
  assert.equal(stream.status, "stopped");
  assert.equal(clock.pending(), 0);
});

test("reconnect uses Last-Event-ID and exponential backoff", async () => {
  const { clock, server, events, stream } = makeStream();
  stream.start();
  await flush();
  server.responses[0].push("event: hello\ndata: {\"cursor\":10}\n\nid: 11\nevent: item\ndata: {\"id\":11}\n\n");
  await flush();
  // server closes connection cleanly -> reconnect scheduled with initial backoff
  server.responses[0].close();
  await flush();
  assert.ok(events.statuses.some((x) => x.s === "reconnecting"));
  assert.equal(server.calls.length, 1);
  clock.advance(499);
  await flush();
  assert.equal(server.calls.length, 1);
  clock.advance(1);
  await flush();
  assert.equal(server.calls.length, 2);
  assert.equal(server.calls[1].lastEventId, 11);
  // drop again before hello resets backoff: next delay should double
  server.responses[1].close();
  await flush();
  clock.advance(999);
  await flush();
  assert.equal(server.calls.length, 2);
  clock.advance(1);
  await flush();
  assert.equal(server.calls.length, 3);
  // hello resets backoff to min
  server.responses[2].push("event: hello\ndata: {\"cursor\":20}\n\n");
  await flush();
  server.responses[2].close();
  await flush();
  clock.advance(500);
  await flush();
  assert.equal(server.calls.length, 4);
  stream.stop();
  await flush();
});

test("reset clears dedupe and updates cursor; heartbeat silence degrades after 30s", async () => {
  const { clock, server, events, stream } = makeStream();
  stream.start();
  await flush();
  server.responses[0].push("id: 15\nevent: item\ndata: {\"id\":15}\n\nevent: reset\ndata: {\"reason\":\"cursor_ahead\",\"cursor\":16}\n\nid: 15\nevent: item\ndata: {\"id\":15}\n\n");
  await flush();
  assert.equal(events.items.length, 2, "reset clears seen ids so replayed item is accepted");
  assert.equal(stream.cursor, 16);
  assert.deepEqual(events.resets, [{ reason: "cursor_ahead", cursor: 16 }]);
  // degrade timer was armed on connect/activity; advance past the silence threshold without frames
  clock.advance(30000);
  await flush();
  assert.equal(stream.status, "degraded");
  assert.ok(events.statuses.some((x) => x.s === "degraded"));
  // reconnect still scheduled after degradation
  clock.advance(500);
  await flush();
  assert.equal(server.calls.length, 2);
  stream.stop();
  await flush();
});

test("stream error status and stop are reported", async () => {
  const { server, events, stream } = makeStream({
    api: {
      openStream: async () => {
        const err = new Error("bad token");
        err.status = 401;
        err.code = "unauthorized";
        throw err;
      },
    },
  });
  stream.start();
  await flush();
  assert.equal(events.errors.length, 1);
  assert.equal(events.errors[0].status, 401);
  assert.equal(events.errors[0].code, "unauthorized");
  stream.stop();
  await flush();
});
