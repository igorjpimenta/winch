import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { createStore } from "../../../../src/store/index.js";
import { startMcpHttpServer } from "../../../../src/mcp/http.js";
import { createOperatorStream } from "../../../../src/operator/stream.js";

let dir, dbPath, store, srv, base;
let savedEnv;
const keys = ["WINCH_BEARER", "WINCH_OPERATOR_TOKEN", "WINCH_OPERATOR_AUDIT_LOG"];

beforeEach(() => {
  savedEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(path.join(tmpdir(), "winch-operator-stream-"));
  dbPath = path.join(dir, "store.sqlite");
  store = createStore({ dbPath });
  process.env.WINCH_BEARER = "mcp-bearer";
  process.env.WINCH_OPERATOR_TOKEN = "operator-secret";
  process.env.WINCH_OPERATOR_AUDIT_LOG = path.join(dir, "audit.jsonl");
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
  for (const k of keys) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function opHeaders(extra = {}) {
  return {
    authorization: "Bearer operator-secret",
    "x-winch-operator-agent": "operator",
    "x-winch-operator-session": "ses_stream_test",
    ...extra,
  };
}

async function start(streamOptions = {}) {
  srv = await startMcpHttpServer({
    store,
    port: 0,
    host: "127.0.0.1",
    logger: { info() {}, warn() {}, error() {} },
    operator: {
      streamOptions: {
        heartbeatMs: 60,
        changeIntervalMs: 40,
        catchupMs: 40,
        replayCap: 3,
        ...streamOptions,
      },
    },
  });
  base = `http://127.0.0.1:${srv.port}`;
  return base;
}

function parseFrame(raw) {
  const lines = raw.split(/\r?\n/);
  const ev = { id: null, event: null, data: null, dataRaw: null, comment: null };
  const comments = [];
  const data = [];
  for (const line of lines) {
    if (line.startsWith(":")) {
      comments.push(line.slice(1).trim());
      continue;
    }
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const field = line.slice(0, idx);
    let value = line.slice(idx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "id") ev.id = value;
    else if (field === "event") ev.event = value;
    else if (field === "data") data.push(value);
  }
  if (data.length) {
    ev.dataRaw = data.join("\n");
    try { ev.data = JSON.parse(ev.dataRaw); } catch { ev.data = null; }
  }
  if (comments.length) ev.comment = comments.join(" ");
  return ev;
}

function openSse(pathname, headers = {}) {
  const url = new URL(base + pathname);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: "GET",
      headers: { accept: "text/event-stream", ...headers },
    }, (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, json, close: () => req.destroy() });
        });
        return;
      }
      const events = [];
      const waiters = [];
      let buffer = "";
      const client = {
        status: res.statusCode,
        headers: res.headers,
        events,
        res,
        waitFor(pred, { timeout = 1500, from = 0 } = {}) {
          for (let i = from; i < events.length; i++) {
            if (pred(events[i])) return Promise.resolve(events[i]);
          }
          return new Promise((resolve, reject) => {
            const waiter = { pred, resolve, reject, timer: null };
            waiter.timer = setTimeout(() => {
              const i = waiters.indexOf(waiter);
              if (i >= 0) waiters.splice(i, 1);
              reject(new Error(`SSE frame timeout; events=${JSON.stringify(events.map((e) => [e.event, e.comment, e.id]))}`));
            }, timeout);
            waiters.push(waiter);
          });
        },
        close() {
          try { res.destroy(); } catch { /* ignore */ }
          try { req.destroy(); } catch { /* ignore */ }
        },
      };
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const rawFrame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const ev = parseFrame(rawFrame);
          events.push(ev);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].pred(ev)) {
              const w = waiters[i];
              clearTimeout(w.timer);
              waiters.splice(i, 1);
              w.resolve(ev);
            }
          }
        }
      });
      res.on("error", () => {});
      resolve(client);
    });
    req.on("error", reject);
    req.end();
  });
}

function seedTask() {
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready", assigned: "builder", assigneeHarness: "system",
  });
  return { epic, story, task };
}

test("SSE auth and identity use the same token/identity contract", async () => {
  await start();
  const noAuth = await openSse("/operator/stream", { "x-winch-operator-agent": "a", "x-winch-operator-session": "s" });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.error.code, "unauthorized");
  const badIdentity = await openSse("/operator/stream", { authorization: "Bearer operator-secret" });
  assert.equal(badIdentity.status, 400);
  assert.equal(badIdentity.json.error.code, "invalid_identity");
  const forbidden = await openSse("/operator/stream", opHeaders({ host: "evil.example.com" }));
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.error.code, "forbidden");
});

test("hello then replay from Last-Event-ID (preferred over since), no id on hello, items carry id", async () => {
  const { task } = seedTask();
  const before = store.event.lastEventId();
  store.task.update(task.id, { status: "backlog", assigned: null });
  const e1 = store.event.lastEventId();
  store.task.assign({ id: task.id, agentId: "other", harness: "codex", actor: "test" });
  const e2 = store.event.lastEventId();
  assert.ok(e2 > e1 && e1 > before);
  await start();
  const client = await openSse("/operator/stream?since=0", opHeaders({ "last-event-id": String(before) }));
  assert.equal(client.status, 200);
  assert.match(client.headers["content-type"], /text\/event-stream/);
  const hello = await client.waitFor((e) => e.event === "hello");
  assert.equal(hello.id, null);
  assert.equal(hello.data.cursor, e2);
  const item1 = await client.waitFor((e) => e.event === "item" && e.id === String(e1));
  const item2 = await client.waitFor((e) => e.event === "item" && e.id === String(e2));
  assert.equal(item1.data.type, "event");
  assert.equal(item1.data.item.id, task.id);
  assert.equal(item2.data.id, e2);
  // since=0 was ignored because Last-Event-ID had precedence.
  assert.equal(client.events.filter((e) => e.event === "item").length, 2);
  client.close();
});

test("malformed, ahead and oversized cursors send reset without an SSE id", async () => {
  const { task } = seedTask();
  await start();
  const bad = await openSse("/operator/stream?since=abc", opHeaders());
  const badReset = await bad.waitFor((e) => e.event === "reset");
  assert.equal(badReset.id, null);
  assert.equal(badReset.data.reason, "invalid_cursor");
  assert.equal(typeof badReset.data.cursor, "number");
  bad.close();

  const latest = store.event.lastEventId();
  const ahead = await openSse("/operator/stream", opHeaders({ "last-event-id": String(latest + 99) }));
  const aheadReset = await ahead.waitFor((e) => e.event === "reset");
  assert.equal(aheadReset.id, null);
  assert.equal(aheadReset.data.reason, "cursor_ahead");
  assert.equal(aheadReset.data.cursor, latest);
  ahead.close();

  const before = latest;
  for (let i = 0; i < 4; i++) {
    store.task.update(task.id, { priority: 10 + i });
    store.event.append({
      itemId: task.id, fromStatus: store.task.get(task.id).status,
      toStatus: store.task.get(task.id).status, kind: "task.updated", actor: "test", note: `n${i}`,
    });
  }
  assert.ok(store.event.lastEventId() - before > 3);
  const cap = await openSse(`/operator/stream?since=${before}`, opHeaders());
  const capReset = await cap.waitFor((e) => e.event === "reset");
  assert.equal(capReset.id, null);
  assert.equal(capReset.data.reason, "replay_cap");
  assert.equal(cap.events.filter((e) => e.event === "item").length, 0);
  cap.close();
});

test("live in-process item push and out-of-process catch-up both fan out", async () => {
  const { task } = seedTask();
  await start();
  const current = store.event.lastEventId();
  const client = await openSse(`/operator/stream?since=${current}`, opHeaders());
  await client.waitFor((e) => e.event === "hello" && e.data.cursor === current);

  store.task.update(task.id, { status: "backlog", assigned: null });
  const live = await client.waitFor((e) => e.event === "item" && e.data.item.id === task.id);
  assert.equal(live.data.type, "event");
  assert.equal(live.data.kind, "task.updated");

  const store2 = createStore({ dbPath });
  try {
    // Ensure store2 sees the current row, then write from the second connection.
    store2.task.assign({ id: task.id, agentId: "remote", harness: "codex", actor: "remote" });
    const remote = await client.waitFor((e) => e.event === "item" && Number(e.id) > Number(live.id));
    assert.equal(remote.data.item.id, task.id);
    assert.equal(remote.data.kind, "task.assigned");
  } finally {
    store2.close();
  }
  // Assert that an event written through the second connection is seen by catch-up.
  const store3 = createStore({ dbPath });
  try {
    const evId = store3.event.append({
      itemId: task.id, fromStatus: "ready", toStatus: "ready", kind: "task.updated", actor: "remote", note: "out-of-process",
    });
    const caught = await client.waitFor((e) => e.event === "item" && e.id === String(evId));
    assert.equal(caught.data.note, "out-of-process");
  } finally {
    store3.close();
  }
  client.close();
});

test("non-item changes emit scoped invalidations coalesced per interval with no id", async () => {
  const { task } = seedTask();
  await start();
  const current = store.event.lastEventId();
  const client = await openSse(`/operator/stream?since=${current}`, opHeaders());
  await client.waitFor((e) => e.event === "hello");
  store.webhook.upsert({
    topic: "dispatch", id: "e1", harness: "system", executorId: "e1",
    url: "http://127.0.0.1:9/wake", bearer: "secret", managed: false,
  });
  store.usage.record({
    harness: "system", agent: "builder", session: "s-live", itemId: task.id,
    usage: { model: "m", tokensIn: 1, tokensOut: 2 }, at: Date.now(),
  });
  const inv = await client.waitFor((e) => e.event === "invalidate");
  assert.equal(inv.id, null);
  assert.deepEqual(inv.data.scopes.sort(), ["activity", "dispatch"]);
  client.close();
});

test("heartbeat comments arrive; multiple clients receive the same envelope; disconnect cleanup works", async () => {
  const { task } = seedTask();
  await start();
  const current = store.event.lastEventId();
  const c1 = await openSse(`/operator/stream?since=${current}`, opHeaders());
  const c2 = await openSse(`/operator/stream?since=${current}`, opHeaders());
  await Promise.all([c1.waitFor((e) => e.event === "hello"), c2.waitFor((e) => e.event === "hello")]);
  const hb = await c1.waitFor((e) => e.comment === "heartbeat", { timeout: 500 });
  assert.match(hb.comment, /heartbeat/);

  store.task.update(task.id, { status: "backlog", assigned: null });
  const [ev1, ev2] = await Promise.all([
    c1.waitFor((e) => e.event === "item"),
    c2.waitFor((e) => e.event === "item"),
  ]);
  assert.equal(ev1.id, ev2.id);
  assert.deepEqual(ev1.data, ev2.data);
  c1.close();
  c2.close();
});

test("slow client is disconnected from write buffer pressure; shutdown ends SSE responses", async () => {
  const { task } = seedTask();
  const stream = createOperatorStream({
    store,
    logger: { warn() {}, error() {} },
    heartbeatMs: 10000,
    changeIntervalMs: 10000,
    catchupMs: 10000,
    slowClientBytes: 10,
  });
  const res = new EventEmitter();
  res.writableLength = 1000;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = () => {};
  res.flushHeaders = () => {};
  res.write = () => true;
  res.end = () => {};
  res.destroy = () => { res.destroyed = true; };
  const req = { rawHeaders: [], headers: {} };
  stream.handle(req, res, new URL("http://localhost/operator/stream"), { agent: "a", session: "s" });
  assert.equal(stream.clientCount(), 1);
  store.task.update(task.id, { status: "backlog", assigned: null });
  assert.equal(res.destroyed, true);
  assert.equal(stream.clientCount(), 0);
  stream.close();

  // disconnect cleanup via res close event on a normal fake response
  const stream2 = createOperatorStream({
    store,
    logger: { warn() {}, error() {} },
    heartbeatMs: 10000,
    changeIntervalMs: 10000,
    catchupMs: 10000,
  });
  const res2 = new EventEmitter();
  res2.writableLength = 0;
  res2.writableEnded = false;
  res2.destroyed = false;
  res2.writeHead = () => {};
  res2.flushHeaders = () => {};
  res2.write = () => true;
  res2.end = () => {};
  res2.destroy = () => { res2.destroyed = true; };
  stream2.handle({ rawHeaders: [], headers: {} }, res2, new URL("http://localhost/operator/stream"), null);
  assert.equal(stream2.clientCount(), 1);
  res2.emit("close");
  assert.equal(stream2.clientCount(), 0);
  stream2.close();

  // real server shutdown closes an open SSE response so close() resolves
  await start();
  const live = await openSse("/operator/stream", opHeaders());
  await live.waitFor((e) => e.event === "hello");
  await Promise.race([
    srv.close().then(() => { srv = undefined; }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("server close timed out")), 1000)),
  ]);
  live.close();
});
