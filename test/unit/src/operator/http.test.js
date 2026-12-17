import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { createStore } from "../../../../src/store/index.js";
import { startMcpHttpServer } from "../../../../src/mcp/http.js";

const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
});

let dir, dbPath, store, srv, base, logPath;
let savedEnv;

const savedKeys = ["WINCH_BEARER", "WINCH_OPERATOR_AUDIT_LOG"];

beforeEach(() => {
  savedEnv = Object.fromEntries(savedKeys.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(path.join(tmpdir(), "winch-operator-http-"));
  dbPath = path.join(dir, "store.sqlite");
  logPath = path.join(dir, "operator-audit.jsonl");
  store = createStore({ dbPath });
  process.env.WINCH_BEARER = "mcp-bearer-secret";
  process.env.WINCH_OPERATOR_AUDIT_LOG = logPath;
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
  for (const key of savedKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

async function start(options = {}) {
  srv = await startMcpHttpServer({
    store,
    port: 0,
    host: "127.0.0.1",
    logger: { info() {}, warn() {}, error() {} },
    operator: options,
  });
  base = `http://127.0.0.1:${srv.port}`;
  return base;
}

function opHeaders(agent = "operator", session = "ses_http_test", token = "mcp-bearer-secret") {
  return {
    authorization: `Bearer ${token}`,
    "x-winch-operator-agent": agent,
    "x-winch-operator-session": session,
  };
}

function request(baseUrl, pathname, { method = "GET", headers = {}, body } = {}) {
  const url = new URL(baseUrl + pathname);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.end(typeof body === "string" ? body : JSON.stringify(body));
    else req.end();
  });
}

function seedGraph() {
  const epic = store.epic.create({ title: "HTTP Epic", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "HTTP Story", status: "in_progress" });
  const parent = store.task.create({
    storyId: story.id, title: "Parent task", status: "ready",
    assigned: "builder", assigneeHarness: "system",
  });
  const hitl = store.task.create({
    storyId: story.id, title: "Review", status: "ready",
    assigned: "human", assigneeHarness: "human_in_the_loop",
  });
  store.dep.addRaw({ fromId: parent.id, toId: hitl.id });
  return { epic, story, parent, hitl };
}

function auditLines() {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("operator routes share WINCH_BEARER; /health and /mcp unaffected when it is unset", async () => {
  await start();
  const ok = await request(base, "/operator/queues", { headers: opHeaders() });
  assert.equal(ok.status, 200);
  delete process.env.WINCH_BEARER;
  const r = await request(base, "/operator/queues", { headers: opHeaders() });
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "operator_disabled");
  const health = await request(base, "/health");
  assert.equal(health.status, 200);
  const mcp = await request(base, "/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer mcp-bearer-secret",
      "x-winch-harness": "test",
      accept: "application/json, text/event-stream",
    },
    body: INIT,
  });
  assert.equal(mcp.status, 200);
});

test("shared WINCH_BEARER opens both /mcp and /operator; wrong bearer is rejected", async () => {
  await start();
  const mcp = await request(base, "/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer mcp-bearer-secret",
      "x-winch-harness": "test",
      accept: "application/json, text/event-stream",
    },
    body: INIT,
  });
  assert.equal(mcp.status, 200);
  const oper = await request(base, "/operator/queues", { headers: opHeaders("operator", "ses_x") });
  assert.equal(oper.status, 200);
  const wrongOperator = await request(base, "/operator/queues", {
    headers: opHeaders("operator", "ses_x", "not-the-bearer"),
  });
  assert.equal(wrongOperator.status, 401);
  assert.equal(wrongOperator.json.error.code, "unauthorized");
  const wrongMcp = await request(base, "/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer not-the-bearer",
      "x-winch-harness": "test",
      accept: "application/json, text/event-stream",
    },
    body: INIT,
  });
  assert.equal(wrongMcp.status, 401);
});

test("operator auth rejects missing, malformed, duplicate and wrong bearer", async () => {
  await start();
  assert.equal((await request(base, "/operator/queues", { headers: { "x-winch-operator-agent": "a", "x-winch-operator-session": "s" } })).status, 401);
  assert.equal((await request(base, "/operator/queues", { headers: { ...opHeaders(), authorization: "Token mcp-bearer-secret" } })).status, 401);
  assert.equal((await request(base, "/operator/queues", { headers: { ...opHeaders(), authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await request(base, "/operator/queues", { headers: { ...opHeaders(), authorization: ["Bearer mcp-bearer-secret", "Bearer mcp-bearer-secret"] } })).status, 401);
  const query = await request(base, "/operator/queues?token=mcp-bearer-secret", {
    headers: { "x-winch-operator-agent": "a", "x-winch-operator-session": "s" },
  });
  assert.equal(query.status, 401);
});

test("identity headers: missing, duplicate, malformed and reserved values are 400 invalid_identity", async () => {
  await start();
  const cases = [
    { authorization: "Bearer mcp-bearer-secret" },
    { authorization: "Bearer mcp-bearer-secret", "x-winch-operator-agent": "a" },
    { authorization: "Bearer mcp-bearer-secret", "x-winch-operator-session": "s" },
    { ...opHeaders("unknown", "s") },
    { ...opHeaders("instance:abc", "s") },
    { ...opHeaders("human", "s") },
    { ...opHeaders("a", "unknown") },
    { ...opHeaders("a", "instance:x") },
    { ...opHeaders("a", "human_in_the_loop") },
    { ...opHeaders("a,b", "s") },
    { ...opHeaders("a", "s"), "x-winch-operator-agent": ["a", "b"] },
    { ...opHeaders("a", "s"), "x-winch-operator-session": ["s", "s2"] },
  ];
  for (const headers of cases) {
    const r = await request(base, "/operator/queues", { headers });
    assert.equal(r.status, 400, JSON.stringify(headers));
    assert.equal(r.json.error.code, "invalid_identity");
  }
  const ok = await request(base, "/operator/queues", { headers: opHeaders() });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.error, undefined);
});

test("local-only Host/Origin guard matches /mcp and rejects non-local with 403 forbidden", async () => {
  await start();
  assert.equal((await request(base, "/operator/queues", { headers: { ...opHeaders(), host: "evil.example.com" } })).status, 403);
  const forbidden = await request(base, "/operator/queues", { headers: { ...opHeaders(), origin: "http://evil.example.com" } });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.error.code, "forbidden");
  const port = new URL(base).port;
  assert.equal((await request(base, "/operator/queues", { headers: { ...opHeaders(), host: `localhost:${port}` } })).status, 200);
  assert.equal((await request(base, "/operator/queues", { headers: { ...opHeaders(), origin: `http://127.0.0.1:${port}` } })).status, 200);
});

test("read routes return snapshots with cursor, and errors map to structured shapes", async () => {
  await start();
  const { parent } = seedGraph();
  store.webhook.upsert({
    topic: "dispatch", id: "e1", harness: "system", executorId: "e1",
    url: "http://127.0.0.1:9/wake", bearer: "webhook-secret-value", managed: false,
  });
  const h = opHeaders();
  for (const p of [
    "/operator/queues?limit=5",
    "/operator/backlog",
    `/operator/backlog?epicId=${encodeURIComponent(parent.epic_id)}`,
    "/operator/dispatch?deliveryLimit=5",
    "/operator/activity?usageLimit=5&attemptLimit=5",
    "/operator/search?q=Parent&limit=5",
    "/operator/events?since=0&limit=10",
    "/operator/capabilities",
  ]) {
    const r = await request(base, p, { headers: h });
    assert.equal(r.status, 200, p);
    assert.equal(typeof r.json.cursor, "number", p);
  }
  const dispatch = await request(base, "/operator/dispatch", { headers: h });
  assert.ok(!dispatch.text.includes("webhook-secret-value"));
  assert.equal(dispatch.json.webhooks[0].bearerSet, true);
  const caps = await request(base, "/operator/capabilities", { headers: h });
  const repo = caps.json.capabilities.find((c) => c.name === "repo");
  assert.equal(repo.enabled, true);
  assert.ok(repo.verbs.some((v) => v.verb === "bind" && v.args?.required?.includes("remote")));
  assert.ok(repo.verbs.some((v) => v.verb === "checkout" && v.class === "prepare"));

  const missingQ = await request(base, "/operator/search", { headers: h });
  assert.equal(missingQ.status, 400);
  assert.equal(missingQ.json.error.code, "invalid_args");
  const badLimit = await request(base, "/operator/queues?limit=0", { headers: h });
  assert.equal(badLimit.status, 400);
  assert.equal(badLimit.json.error.code, "invalid_args");
  const missingEpic = await request(base, "/operator/backlog?epicId=ITM-nope", { headers: h });
  assert.equal(missingEpic.status, 404);
  assert.equal(missingEpic.json.error.code, "not_found");
  const wrongMethod = await request(base, "/operator/queues", { method: "POST", headers: h, body: {} });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.json.error.code, "method_not_allowed");
  const unknownRoute = await request(base, "/operator/unknown", { headers: h });
  assert.equal(unknownRoute.status, 404);
  assert.equal(unknownRoute.json.error.code, "not_found");
});

test("action POST: success, schema errors, HTML audit coverage for auth/validation failures", async () => {
  await start();
  const { hitl } = seedGraph();
  const h = opHeaders("operator", "ses_action");

  const badJson = await request(base, "/operator/actions/resume", { method: "POST", headers: h, body: "{nope" });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, "invalid_body");

  const badArgs = await request(base, "/operator/actions/hitl-resolve", { method: "POST", headers: h, body: {} });
  assert.equal(badArgs.status, 400);
  assert.equal(badArgs.json.error.code, "invalid_args");

  const wrongToken = await request(base, "/operator/actions/resume", {
    method: "POST",
    headers: opHeaders("operator", "ses_action", "wrong-token"),
    body: { taskId: hitl.id },
  });
  assert.equal(wrongToken.status, 401);

  const unknown = await request(base, "/operator/actions/nope", { method: "POST", headers: h, body: {} });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, "not_found");

  const ok = await request(base, "/operator/actions/hitl-resolve", {
    method: "POST", headers: h, body: { taskId: hitl.id, note: "approved" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.result.task.status, "done");
  const ev = store.db.prepare("SELECT * FROM item_events WHERE item_id=? ORDER BY id DESC LIMIT 1").get(hitl.id);
  assert.equal(ev.actor, "winch-tui:operator");

  const lines = auditLines();
  assert.equal(lines.filter((l) => l.action === "hitl-resolve" && l.phase === "start").length, 1);
  const resultLine = lines.find((l) => l.action === "hitl-resolve" && l.phase === "result" && l.status === 200);
  assert.equal(resultLine.status, 200);
  const failedAuth = lines.find((l) => l.action === "resume" && l.phase === "result" && l.status === 401);
  assert.equal(failedAuth.actor, null);
  const failedArgs = lines.find((l) => l.action === "hitl-resolve" && l.phase === "result" && l.status === 400);
  assert.equal(failedArgs.actor, "winch-tui:operator");
  assert.equal(lines.filter((l) => l.status === 401 && l.action === "resume" && l.phase === "start").length, 0);
});

test("slow capability action keeps /health responsive while in flight", async () => {
  await start();
  const { parent: task } = seedGraph();
  let release;
  const gate = new Promise((r) => { release = r; });
  let entered;
  const started = new Promise((r) => { entered = r; });
  store.capability.modules.repo.meta.verbs.slow = {
    class: "admin",
    network: false,
    summary: "slow test action",
    args: { type: "object", additionalProperties: false, properties: {} },
  };
  store.capability.modules.repo.actions.slow = async () => {
    entered();
    await gate;
    return { itemId: task.id, done: true };
  };
  const pending = request(base, "/operator/actions/capability-verb", {
    method: "POST",
    headers: opHeaders(),
    body: { capability: "repo", verb: "slow", itemId: task.id },
  });
  await started;
  const t0 = Date.now();
  const health = await request(base, "/health");
  const elapsed = Date.now() - t0;
  assert.equal(health.status, 200);
  assert.ok(elapsed < 150, `expected /health <150ms, got ${elapsed}`);
  release();
  const done = await pending;
  assert.equal(done.status, 200);
  assert.equal(done.json.ok, true);
  assert.deepEqual(done.json.result, { itemId: task.id, done: true });
});
