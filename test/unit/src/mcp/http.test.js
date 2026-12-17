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

let dir, store, srv, bearer;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-mcp-http-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  bearer = process.env.WINCH_BEARER;
  process.env.WINCH_BEARER = "test-bearer";
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
  if (bearer === undefined) delete process.env.WINCH_BEARER;
  else process.env.WINCH_BEARER = bearer;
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

function rpc(base, payload, headers = {}) {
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
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, raw }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

function rpcJson(raw) {
  const line = raw.split("\n").find((entry) => entry.startsWith("data:"));
  return JSON.parse(line ? line.slice(5).trim() : raw);
}

test("mcp-http exposes permission_prompt for Streamable HTTP MCP clients", async () => {
  const base = await start();
  const init = await rpc(base, JSON.parse(INIT), auth());
  assert.equal(init.status, 200);
  const sessionId = init.headers["mcp-session-id"];
  assert.ok(sessionId);
  const sessionHeaders = { ...auth(), "mcp-session-id": sessionId };
  const notified = await rpc(base, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionHeaders);
  assert.equal(notified.status, 202);

  const listed = await rpc(base, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sessionHeaders);
  assert.equal(listed.status, 200);
  const names = (rpcJson(listed.raw).result?.tools ?? []).map((tool) => tool.name);
  assert.ok(names.includes("permission_prompt"), "HTTP MCP exposes permission_prompt");
  assert.ok(names.includes("backlog_claim"));

  const called = await rpc(base, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "permission_prompt",
      arguments: {
        tool_name: "Bash",
        tool_use_id: "tu-http",
        input: { command: "ls" },
        winch_agent: "atlas",
        winch_session: "sess-http",
      },
    },
  }, sessionHeaders);
  assert.equal(called.status, 200);
  const result = rpcJson(called.raw).result;
  assert.equal(result.isError, undefined);
  const decision = JSON.parse(result.content[0].text);
  assert.equal(decision.behavior, "deny");
  assert.match(decision.message, /claim or accept the wake before requesting tools/);
});
