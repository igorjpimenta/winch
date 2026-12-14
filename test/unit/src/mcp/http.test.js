import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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

let dir, store, srv, bearer, bearers, agentProfiles;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-mcp-http-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  bearer = process.env.WINCH_BEARER;
  bearers = process.env.WINCH_BEARERS;
  agentProfiles = process.env.WINCH_AGENT_PROFILES;
  process.env.WINCH_BEARER = "test-bearer";
  process.env.WINCH_BEARERS = JSON.stringify({
    "tok-planner": "planner",
    "tok-worker": { profile: "worker" },
    "tok-operator": "operator",
  });
  delete process.env.WINCH_AGENT_PROFILES;
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
  if (bearer === undefined) delete process.env.WINCH_BEARER;
  else process.env.WINCH_BEARER = bearer;
  if (bearers === undefined) delete process.env.WINCH_BEARERS;
  else process.env.WINCH_BEARERS = bearers;
  if (agentProfiles === undefined) delete process.env.WINCH_AGENT_PROFILES;
  else process.env.WINCH_AGENT_PROFILES = agentProfiles;
});

async function start() {
  srv = await startMcpHttpServer({ store, port: 0, host: "127.0.0.1" });
  return `http://127.0.0.1:${srv.port}`;
}

function post(base, { headers = {}, body = INIT } = {}) {
  const url = new URL(`${base}/mcp`);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: "/mcp",
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
    }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const auth = () => ({ authorization: "Bearer test-bearer", "x-winch-harness": "test" });

test("mcp-http rejects a non-local Host before auth", async () => {
  const base = await start();
  assert.equal(await post(base, { headers: { host: "evil.example.com" } }), 403);
  assert.equal(await post(base, { headers: { host: "evil.example.com", ...auth() } }), 403);
});

test("mcp-http rejects a non-local Origin", async () => {
  const base = await start();
  assert.equal(await post(base, { headers: { origin: "http://evil.example.com", ...auth() } }), 403);
  assert.equal(await post(base, { headers: { origin: "http://8.8.8.8", ...auth() } }), 403);
});

test("mcp-http accepts loopback Host and Origin", async () => {
  const base = await start();
  const port = new URL(base).port;
  assert.equal(await post(base, { headers: auth() }), 200);
  assert.equal(await post(base, { headers: { host: `localhost:${port}`, ...auth() } }), 200);
  assert.equal(await post(base, { headers: { origin: `http://127.0.0.1:${port}`, ...auth() } }), 200);
});


function rpc(base, { token = "test-bearer", method, params = {}, sessionId = null, id = 1, body = undefined }) {
  const url = new URL(`${base}/mcp`);
  const payload = body !== undefined ? body : JSON.stringify({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: "/mcp",
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "x-winch-harness": "test",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const ct = String(res.headers["content-type"] ?? "");
        let message = null;
        if (text.trim()) {
          if (ct.includes("text/event-stream")) {
            for (const line of text.split("\n")) {
              if (!line.startsWith("data:")) continue;
              try {
                const obj = JSON.parse(line.slice(5).trim());
                if (obj.id === id) message = obj;
              } catch {}
            }
          } else {
            try { message = JSON.parse(text); } catch { message = text; }
          }
        }
        resolve({ status: res.statusCode, headers: res.headers, message, text });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

async function openSession(base, token) {
  const init = await rpc(base, {
    token,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  assert.equal(init.status, 200, `initialize failed: ${init.text}`);
  const sessionId = init.headers["mcp-session-id"];
  assert.ok(sessionId, "initialize did not return a session id");
  const ready = await rpc(base, {
    token,
    sessionId,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.ok(ready.status === 202 || ready.status === 200, `initialized notification status ${ready.status}`);
  return sessionId;
}

async function listTools(base, token) {
  const sessionId = await openSession(base, token);
  const res = await rpc(base, { token, sessionId, method: "tools/list", params: {}, id: 2 });
  assert.equal(res.status, 200);
  return res.message.result;
}

test("tools/list follows the bearer's profile per request and carries a private cache scope", async () => {
  const base = await start();
  const planner = await listTools(base, "tok-planner");
  const plannerNames = planner.tools.map((t) => t.name);
  assert.ok(plannerNames.includes("backlog_capability_read"));
  assert.ok(plannerNames.includes("backlog_capability_describe"));
  assert.ok(plannerNames.includes("backlog_capability_list"));
  assert.ok(plannerNames.includes("backlog_claim"), "backlog tools stay on every profile");
  assert.equal(plannerNames.includes("backlog_capability_bind"), false);
  assert.equal(plannerNames.includes("backlog_capability_prepare"), false);
  assert.equal(plannerNames.includes("backlog_capability_admin"), false);
  assert.equal(planner.cacheScope, "private");

  const worker = await listTools(base, "tok-worker");
  const workerNames = worker.tools.map((t) => t.name);
  assert.ok(workerNames.includes("backlog_capability_bind"));
  assert.ok(workerNames.includes("backlog_capability_prepare"));
  assert.equal(workerNames.includes("backlog_capability_admin"), false);

  const operator = await listTools(base, "tok-operator");
  assert.equal(operator.tools.length, 19);
  assert.ok(operator.tools.some((t) => t.name === "backlog_capability_admin"));
});

test("a hidden tool call answers unknown tool before dispatch, and a bad bearer is 401", async () => {
  const base = await start();
  const sessionId = await openSession(base, "tok-planner");
  const res = await rpc(base, {
    token: "tok-planner",
    sessionId,
    id: 3,
    method: "tools/call",
    params: { name: "backlog_capability_admin", arguments: { capability: "repo", verb: "prune" } },
  });
  assert.equal(res.status, 200);
  assert.ok(res.message.error, "hidden tool is a protocol error");
  assert.match(res.message.error.message, /unknown tool: backlog_capability_admin/);

  assert.equal(await post(base, { headers: { authorization: "Bearer wrong", "x-winch-harness": "test" } }), 401);
});

test("the same session's list follows the auth on each request, not the connection", async () => {
  const base = await start();
  const sessionId = await openSession(base, "tok-planner");
  const asPlanner = await rpc(base, { token: "tok-planner", sessionId, method: "tools/list", params: {}, id: 4 });
  const asOperator = await rpc(base, { token: "tok-operator", sessionId, method: "tools/list", params: {}, id: 5 });
  assert.equal(asPlanner.message.result.tools.some((t) => t.name === "backlog_capability_admin"), false);
  assert.equal(asOperator.message.result.tools.some((t) => t.name === "backlog_capability_admin"), true);
});

test("a per-agent profile narrows the bearer's grant at call time", async () => {
  process.env.WINCH_AGENT_PROFILES = JSON.stringify({ "agent-small": "planner" });
  const base = await start();
  const sessionId = await openSession(base, "tok-worker");
  const res = await rpc(base, {
    token: "tok-worker",
    sessionId,
    id: 6,
    method: "tools/call",
    params: {
      name: "backlog_capability_bind",
      arguments: {
        capability: "repo", verb: "bind", itemId: "TASK-nope",
        args: { remote: "/tmp/x" }, winch_agent: "agent-small", winch_session: "s1",
      },
    },
  });
  assert.ok(res.message.error, "narrowed agent sees the tool as unknown");
  assert.match(res.message.error.message, /unknown tool: backlog_capability_bind/);
});
