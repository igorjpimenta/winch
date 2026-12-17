import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { createStore } from "../../../../src/store/index.js";
import { startMcpHttpServer } from "../../../../src/mcp/http.js";
import { lastGoodPath } from "../../../../src/profiles/index.js";
import { TOOL_DEFS } from "../../../../src/tools/definitions.js";

const BEARER = "test-bearer";
const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};

const PROFILES = `profiles:
  planner:
    tools:
      backlog_get:
        allow: [id]
      backlog_plan:
        allow: [epic, stories]
      backlog_capability_list: {}
      backlog_capability_describe: {}
      backlog_capability_read:
        repo:
          read: {}
          list:
            allow: [itemId, epicId, storyId]
  worker:
    tools:
      backlog_accept_*: {}
      backlog_claim: {}
      backlog_get: {}
      backlog_capability_read:
        workspace: {}
        repo:
          read: {}
          list: {}
      backlog_capability_bind:
        repo:
          bind:
            allow: [remote, base, branch]
            deny: [force]
      backlog_capability_prepare:
        repo:
          checkout:
            allowValues:
              force: [false]
            denyValues:
              force: [true]
`;

let dir, store, srv, profilesPath;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-mcp-http-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  profilesPath = path.join(dir, "profiles.yaml");
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function start({ profiles = null, env = { WINCH_BEARER: BEARER, HOME: dir } } = {}) {
  if (profiles !== null) writeFileSync(profilesPath, profiles);
  srv = await startMcpHttpServer({
    store,
    port: 0,
    host: "127.0.0.1",
    env,
    profilesPath,
    watchIntervalMs: 50,
  });
  return `http://127.0.0.1:${srv.port}`;
}

function rawPost(base, { headers = {}, body = JSON.stringify(INIT) } = {}) {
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
        "x-winch-harness": "test",
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function rpc(base, { token = BEARER, method, params = {}, sessionId = null, id = 1, body = undefined, headers = {} }) {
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
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "x-winch-harness": "test",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        ...headers,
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

async function openSession(base, profileToken = null, token = BEARER) {
  const headers = profileToken ? { "x-winch-profile-token": profileToken } : {};
  const init = await rpc(base, {
    token,
    method: "initialize",
    params: INIT.params,
    headers,
  });
  assert.equal(init.status, 200, `initialize failed: ${init.text}`);
  const sessionId = init.headers["mcp-session-id"];
  assert.ok(sessionId, "initialize did not return a session id");
  const ready = await rpc(base, {
    token,
    sessionId,
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.ok(ready.status === 202 || ready.status === 200, `initialized notification status ${ready.status}`);
  return sessionId;
}

async function listTools(base, profileToken, token = BEARER) {
  const sessionId = await openSession(base, profileToken, token);
  const headers = profileToken ? { "x-winch-profile-token": profileToken } : {};
  const res = await rpc(base, { token, sessionId, headers, method: "tools/list", params: {}, id: 2 });
  assert.equal(res.status, 200);
  return res.message.result;
}

async function callTool(base, { profileToken, sessionId, token = BEARER, name, args = {}, id = 3 }) {
  const headers = profileToken ? { "x-winch-profile-token": profileToken } : {};
  return rpc(base, { token, sessionId, headers, id, method: "tools/call", params: { name, arguments: args } });
}

async function waitFor(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return false;
}

test("startup refuses without WINCH_BEARER", async () => {
  await assert.rejects(
    () => start({ env: {} }),
    /refuses without WINCH_BEARER/,
  );
  srv = undefined;
});

test("WINCH_BEARER is mandatory on every request and profile tokens never authenticate alone", async () => {
  const base = await start({ profiles: null });
  assert.equal((await rawPost(base, { headers: { authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await rawPost(base, { headers: {} })).status, 401);
  assert.equal((await rawPost(base, { headers: { authorization: "Basic abc" } })).status, 401);
  assert.equal((await rawPost(base, { headers: { authorization: "Bearer" } })).status, 401);
  const tok = store.mcpToken.add({ profile: "planner" }).token;
  assert.equal((await rawPost(base, { headers: { "x-winch-profile-token": tok } })).status, 401);
  assert.equal((await rawPost(base, { headers: { authorization: `Bearer ${BEARER}` } })).status, 200);
});

test("absent profiles file gives full access, ignores the profile header and watches for a created file", async () => {
  const base = await start({ profiles: null });
  assert.equal(srv.profiles.loaded, false);
  const tok = store.mcpToken.add({ profile: "planner" }).token;
  const ignored = await rawPost(base, {
    headers: { authorization: `Bearer ${BEARER}`, "x-winch-profile-token": "not-even-valid" },
  });
  assert.equal(ignored.status, 200);
  const sessionId = await openSession(base);
  const list = await rpc(base, {
    token: BEARER, sessionId, headers: { "x-winch-profile-token": tok },
    method: "tools/list", params: {}, id: 2,
  });
  assert.equal(list.status, 200);
  assert.equal(list.message.result.tools.length, TOOL_DEFS.length);
  assert.equal(list.message.result.cacheScope, "private");

  writeFileSync(profilesPath, PROFILES);
  assert.equal(await waitFor(() => srv.profiles.loaded), true);
  const missing = await rawPost(base, {
    headers: { authorization: `Bearer ${BEARER}` },
  });
  assert.equal(missing.status, 401, "once profiles load, the profile token becomes mandatory");
  const withToken = await rawPost(base, {
    headers: { authorization: `Bearer ${BEARER}`, "x-winch-profile-token": tok },
  });
  assert.equal(withToken.status, 200);
});

test("loaded profiles scope tools/list by the token's single profile and keep schemas unchanged", async () => {
  const base = await start({ profiles: PROFILES });
  const planner = store.mcpToken.add({ profile: "planner" }).token;
  const worker = store.mcpToken.add({ profile: "worker" }).token;

  const plannerList = await listTools(base, planner);
  const plannerNames = plannerList.tools.map((t) => t.name).sort();
  assert.deepEqual(plannerNames, [
    "backlog_capability_describe",
    "backlog_capability_list",
    "backlog_capability_read",
    "backlog_get",
    "backlog_plan",
  ]);
  assert.equal(plannerList.cacheScope, "private");
  const planDef = plannerList.tools.find((t) => t.name === "backlog_plan");
  const originalPlan = TOOL_DEFS.find((d) => d.name === "backlog_plan");
  assert.deepEqual(planDef.inputSchema, originalPlan.inputSchema);

  const workerList = await listTools(base, worker);
  const workerNames = workerList.tools.map((t) => t.name);
  assert.ok(workerNames.includes("backlog_accept_wake"));
  assert.ok(workerNames.includes("backlog_capability_bind"));
  assert.ok(workerNames.includes("backlog_capability_prepare"));
  assert.equal(workerNames.includes("backlog_capability_admin"), false);
  assert.equal(workerNames.includes("backlog_plan"), false);
});

test("loaded profiles reject missing, malformed, duplicate, invalid and revoked profile tokens with 401", async () => {
  const base = await start({ profiles: PROFILES });
  const created = store.mcpToken.add({ profile: "planner" });
  const good = created.token;
  const h = (extra) => ({ authorization: `Bearer ${BEARER}`, ...extra });
  assert.equal((await rawPost(base, { headers: h({}) })).status, 401);
  assert.equal((await rawPost(base, { headers: h({ "x-winch-profile-token": "wmcp_short" }) })).status, 401);
  assert.equal((await rawPost(base, { headers: h({ "x-winch-profile-token": `${good},${good}` }) })).status, 401);
  assert.equal((await rawPost(base, { headers: h({ "x-winch-profile-token": "wmcp_" + "A".repeat(43) }) })).status, 401);
  assert.equal((await rawPost(base, { headers: h({ "x-winch-profile-token": [good, good] }) })).status, 401);
  assert.equal((await rawPost(base, { headers: h({ authorization: [`Bearer ${BEARER}`, `Bearer ${BEARER}`] }) })).status, 401);
  assert.equal((await rawPost(base, { headers: h({ "x-winch-profile-token": good }) })).status, 200);
  store.mcpToken.revoke(created.id);
  assert.equal((await rawPost(base, { headers: h({ "x-winch-profile-token": good }) })).status, 401);
});

test("denied tools/call answers HTTP 403 with JSON-RPC -32003 and a distinct data.reason", async () => {
  const base = await start({ profiles: PROFILES });
  const planner = store.mcpToken.add({ profile: "planner" }).token;
  const worker = store.mcpToken.add({ profile: "worker" }).token;
  const sessionId = await openSession(base, planner);

  const hidden = await callTool(base, {
    profileToken: planner, sessionId, name: "backlog_capability_bind",
    args: { capability: "repo", verb: "bind", args: { remote: "k" } },
  });
  assert.equal(hidden.status, 403);
  assert.equal(hidden.message.error.code, -32003);
  assert.equal(hidden.message.error.data.reason, "tool_not_granted");

  const ungrantedVerb = await callTool(base, {
    profileToken: planner, sessionId, name: "backlog_capability_read",
    args: { name: "repo", verb: "check", itemId: "x" },
  });
  assert.equal(ungrantedVerb.status, 403);
  assert.equal(ungrantedVerb.message.error.code, -32003);
  assert.equal(ungrantedVerb.message.error.data.reason, "verb_not_granted");

  const ungrantedCap = await callTool(base, {
    profileToken: planner, sessionId, name: "backlog_capability_read",
    args: { name: "workspace", itemId: "x" },
  });
  assert.equal(ungrantedCap.status, 403);
  assert.equal(ungrantedCap.message.error.code, -32003);
  assert.equal(ungrantedCap.message.error.data.reason, "capability_not_granted");

  const argKeyNotAllowed = await callTool(base, {
    profileToken: planner, sessionId, name: "backlog_capability_read",
    args: { name: "repo", verb: "list", args: { bogus: true } },
  });
  assert.equal(argKeyNotAllowed.status, 403);
  assert.equal(argKeyNotAllowed.message.error.data.reason, "arg_key_not_allowed");

  const argDenied = await callTool(base, {
    profileToken: worker, sessionId, name: "backlog_capability_bind",
    args: { capability: "repo", verb: "bind", itemId: "T", args: { remote: "k", force: true } },
  });
  assert.equal(argDenied.status, 403);
  assert.equal(argDenied.message.error.code, -32003);
  assert.equal(argDenied.message.error.data.reason, "arg_key_denied");

  const valueDenied = await callTool(base, {
    profileToken: worker, sessionId, name: "backlog_capability_prepare",
    args: { capability: "repo", verb: "checkout", itemId: "T", args: { force: true } },
  });
  assert.equal(valueDenied.status, 403);
  assert.equal(valueDenied.message.error.data.reason, "arg_value_denied");

  const directNotAllowed = await callTool(base, {
    profileToken: planner, sessionId, name: "backlog_get",
    args: { id: "T", capabilities: ["x"] },
  });
  assert.equal(directNotAllowed.status, 403);
  assert.equal(directNotAllowed.message.error.data.reason, "arg_key_not_allowed");

  // Profile policy runs before capability admission: planner has no workspace
  // grant, so the wrong-class verb is denied by profile before class checks.
  const wrongClass = await callTool(base, {
    profileToken: planner, sessionId, name: "backlog_capability_read",
    args: {
      name: "workspace", verb: "provision", itemId: "T",
      winch_agent: "a", winch_session: "s",
    },
  });
  assert.equal(wrongClass.status, 403);
  assert.equal(wrongClass.message.error.code, -32003);
  assert.equal(wrongClass.message.error.data.reason, "capability_not_granted");
});

test("allowed capability calls preserve nested args through HTTP argument validation", async () => {
  const base = await start({ profiles: PROFILES });
  const planner = store.mcpToken.add({ profile: "planner" }).token;
  const sessionId = await openSession(base, planner);
  const res = await callTool(base, {
    profileToken: planner, sessionId, name: "backlog_capability_read",
    args: {
      name: "repo", verb: "list", args: { itemId: "TASK-nope" },
      winch_agent: "a", winch_session: "s",
    },
  });
  assert.equal(res.status, 200, res.text);
  assert.notEqual(res.message.result.isError, true, res.text);
  assert.deepEqual(JSON.parse(res.message.result.content[0].text), []);
});

test("the same session follows the profile token on each request, not connection state", async () => {
  const base = await start({ profiles: PROFILES });
  const planner = store.mcpToken.add({ profile: "planner" }).token;
  const worker = store.mcpToken.add({ profile: "worker" }).token;
  const sessionId = await openSession(base, planner);

  const asPlanner = await rpc(base, {
    sessionId,
    headers: { "x-winch-profile-token": planner },
    method: "tools/list", params: {}, id: 4,
  });
  const asWorker = await rpc(base, {
    sessionId,
    headers: { "x-winch-profile-token": worker },
    method: "tools/list", params: {}, id: 5,
  });
  assert.equal(asPlanner.message.result.tools.some((t) => t.name === "backlog_plan"), true);
  assert.equal(asPlanner.message.result.tools.some((t) => t.name === "backlog_capability_bind"), false);
  assert.equal(asWorker.message.result.tools.some((t) => t.name === "backlog_capability_bind"), true);
  assert.equal(asWorker.message.result.tools.some((t) => t.name === "backlog_plan"), false);
});

test("an invalid reload rejects the file, restores last-good and keeps serving the old snapshot", async () => {
  const base = await start({ profiles: PROFILES });
  const planner = store.mcpToken.add({ profile: "planner" }).token;
  const sessionId = await openSession(base, planner);
  const before = await callTool(base, { profileToken: planner, sessionId, name: "backlog_get", args: { id: "nope" } });
  assert.equal(before.status, 200);

  writeFileSync(profilesPath, "profiles:\n  planner:\n    tools:\n      backlog_typo: {}\n");
  assert.equal(
    await waitFor(() => readdirSync(dir).some((name) => name.endsWith(".rejected"))),
    true,
  );
  assert.equal(await waitFor(() => existsSync(profilesPath)), true);
  assert.equal(readFileSync(profilesPath, "utf8"), readFileSync(lastGoodPath(profilesPath), "utf8"));
  assert.equal(srv.profiles.snapshot.profiles.has("planner"), true);
  const after = await callTool(base, { profileToken: planner, sessionId, name: "backlog_get", args: { id: "nope" } });
  assert.equal(after.status, 200);
  const list = await rpc(base, {
    sessionId,
    headers: { "x-winch-profile-token": planner },
    method: "tools/list", params: {}, id: 9,
  });
  assert.equal(list.status, 200);
  assert.ok(list.message.result.tools.some((t) => t.name === "backlog_get"));
});

test("a token whose profile disappears from the reloaded file fails closed with profile_not_found", async () => {
  const base = await start({ profiles: PROFILES });
  const planner = store.mcpToken.add({ profile: "planner" }).token;
  const sessionId = await openSession(base, planner);

  writeFileSync(profilesPath, `profiles:
  worker:
    tools:
      backlog_get: {}
`);
  assert.equal(
    await waitFor(() => !srv.profiles.snapshot.profiles.has("planner") && srv.profiles.snapshot.profiles.has("worker")),
    true,
  );
  const res = await callTool(base, { profileToken: planner, sessionId, name: "backlog_get", args: { id: "nope" } });
  assert.equal(res.status, 403);
  assert.equal(res.message.error.code, -32003);
  assert.equal(res.message.error.data.reason, "profile_not_found");
});

test("startup with invalid profiles refuses without last-good and serves restored last-good when present", async () => {
  writeFileSync(profilesPath, PROFILES);
  const first = await start({ profiles: null });
  const tok = store.mcpToken.add({ profile: "planner" }).token;
  assert.equal((await rawPost(first, { headers: { authorization: `Bearer ${BEARER}`, "x-winch-profile-token": tok } })).status, 200);
  await srv.close();
  srv = undefined;
  const good = readFileSync(profilesPath, "utf8");

  writeFileSync(profilesPath, "profiles:\n  planner:\n    tools:\n      missing: {}\n");
  const second = await start({ profiles: null });
  assert.equal(readFileSync(profilesPath, "utf8"), good);
  assert.equal((await rawPost(second, { headers: { authorization: `Bearer ${BEARER}`, "x-winch-profile-token": tok } })).status, 200);
  await srv.close();
  srv = undefined;

  rmSync(lastGoodPath(profilesPath), { force: true });
  rmSync(profilesPath);
  writeFileSync(profilesPath, "profiles: {}\n");
  srv = undefined;
  await assert.rejects(
    () => start({ profiles: null }),
    /refused profiles file/,
  );
});
