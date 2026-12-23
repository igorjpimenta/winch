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
import { notifyApprovalDecision } from "../../../../src/approvals/runtime.js";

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

let dir, store, srv, profilesPath, bearer, allowed;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-mcp-http-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  profilesPath = path.join(dir, "profiles.yaml");
  bearer = process.env.WINCH_BEARER;
  allowed = process.env.WINCH_ALLOWED_HOSTS;
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
  if (bearer === undefined) delete process.env.WINCH_BEARER;
  else process.env.WINCH_BEARER = bearer;
  if (allowed === undefined) delete process.env.WINCH_ALLOWED_HOSTS;
  else process.env.WINCH_ALLOWED_HOSTS = allowed;
});

async function start({ profiles = null, env = null } = {}) {
  if (profiles !== null) writeFileSync(profilesPath, profiles);
  srv = await startMcpHttpServer({
    store,
    port: 0,
    host: "127.0.0.1",
    env: env ?? { ...process.env, WINCH_BEARER: BEARER, HOME: dir },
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


const ASK_PROFILES = `profiles:
  worker:
    tools:
      backlog_claim: {}
      backlog_get: {}
      backlog_update: {}
      backlog_done: {}
    ask:
      backlog_update: true
  limited:
    tools:
      backlog_update:
        denyValues:
          heartbeat: [true]
    ask:
      backlog_update: true
  planner:
    tools:
      backlog_poll_list: {}
      backlog_poll_get: {}
      backlog_poll_answer: {}
`;

function seedClaimedTask(store, { agent = "agent-a", session = "s1", createdBy = null, epicHarness = null } = {}) {
  const epic = store.epic.create({ title: "E", status: "in_progress", createdBy });
  if (epicHarness) {
    store.db.prepare("UPDATE item_state SET assignee_harness=?, assignee_agent=? WHERE item_id=?")
      .run(epicHarness, createdBy ?? agent, epic.id);
  }
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: agent, assigneeHarness: "test",
  });
  store.task.claim({ id: task.id, agentId: agent, harness: "test", session });
  return { epic, story, task };
}

function requestAbortable(base, { token = BEARER, profileToken, method, params, sessionId = null, id = 1 }) {
  const url = new URL(`${base}/mcp`);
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
      ...(profileToken ? { "x-winch-profile-token": profileToken } : {}),
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
  });
  req.on("error", () => {});
  req.end(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return req;
}

test("ask-gated HTTP call blocks, duplicate returns approval_pending, approve notify consumes once", async () => {
  const base = await start({ profiles: ASK_PROFILES });
  const worker = store.mcpToken.add({ profile: "worker" }).token;
  const { task } = seedClaimedTask(store);
  const sessionId = await openSession(base, worker);
  const args = { taskId: task.id, heartbeat: true, comment: "gate me", winch_agent: "agent-a", winch_session: "s1" };
  const firstP = callTool(base, { profileToken: worker, sessionId, name: "backlog_update", args, id: 11 });
  assert.equal(await waitFor(() => store.approval.list({ status: "pending" }).length === 1), true);
  const pending = store.approval.list({ status: "pending" })[0];
  assert.equal(store.task.get(task.id).status, "blocked");
  assert.equal(store.task.get(pending.hitlItemId).parent_id, task.id);
  assert.equal(store.task.get(pending.hitlItemId).execution_kind, "approval");
  assert.equal(store.runtimeEndpoint.list().some((row) => row.id === srv.runtimeId), true);

  const dup = await callTool(base, { profileToken: worker, sessionId, name: "backlog_update", args, id: 12 });
  assert.equal(dup.status, 200, dup.text);
  assert.equal(dup.message.result.isError, true);
  const dupBody = JSON.parse(dup.message.result.content[0].text);
  assert.equal(dupBody.status, "approval_pending");
  assert.equal(dupBody.approvalId, pending.id);
  assert.equal(store.approval.list().length, 1);

  store.approval.decide({ approvalId: pending.id, decision: "approved", decider: "operator", note: "go" });
  assert.equal(store.approval.get(pending.id).status, "approved");
  assert.equal(store.task.get(pending.hitlItemId).status, "in_progress");
  assert.equal(store.task.get(task.id).status, "blocked");
  const notify = await notifyApprovalDecision({ store, approvalId: pending.id, serverId: pending.serverId });
  assert.equal(notify.ok, true);
  assert.equal(notify.notified, true);
  assert.equal(notify.waiters, 1);
  const first = await firstP;
  assert.equal(first.status, 200, first.text);
  assert.notEqual(first.message.result.isError, true, first.text);
  const body = JSON.parse(first.message.result.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(body.task.id, task.id);
  const consumed = store.approval.get(pending.id);
  assert.ok(consumed.consumedAt > 0);
  assert.equal(store.task.get(pending.hitlItemId).status, "done");
  assert.equal(store.task.get(task.id).status, "in_progress");
});

test("ask-gated HTTP deny returns approval_denied and restores target", async () => {
  const base = await start({ profiles: ASK_PROFILES });
  const worker = store.mcpToken.add({ profile: "worker" }).token;
  const { task } = seedClaimedTask(store, { agent: "agent-b", session: "s2" });
  const sessionId = await openSession(base, worker);
  const args = { taskId: task.id, heartbeat: true, winch_agent: "agent-b", winch_session: "s2" };
  const callP = callTool(base, { profileToken: worker, sessionId, name: "backlog_update", args, id: 21 });
  assert.equal(await waitFor(() => store.approval.list({ status: "pending" }).length === 1), true);
  const pending = store.approval.list({ status: "pending" })[0];
  store.approval.decide({ approvalId: pending.id, decision: "denied", decider: "operator", note: "too risky" });
  const notify = await notifyApprovalDecision({ store, approvalId: pending.id, serverId: pending.serverId });
  assert.equal(notify.ok, true);
  assert.equal(notify.notified, true);
  const res = await callP;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.message.result.isError, true);
  const body = JSON.parse(res.message.result.content[0].text);
  assert.equal(body.status, "approval_denied");
  assert.equal(body.approvalId, pending.id);
  assert.equal(body.decision, "denied");
  assert.equal(body.decider, "operator");
  assert.equal(body.note, "too risky");
  assert.equal(store.task.get(pending.hitlItemId).status, "cancelled");
  assert.equal(store.task.get(task.id).status, "in_progress");
});

test("profile denial and schema validation run before ask; unparkable target rejects without rows", async () => {
  const base = await start({ profiles: ASK_PROFILES });
  const worker = store.mcpToken.add({ profile: "worker" }).token;
  const limited = store.mcpToken.add({ profile: "limited" }).token;
  const { story, task } = seedClaimedTask(store);
  const sessionId = await openSession(base, worker);

  const schemaBad = await callTool(base, {
    profileToken: worker, sessionId, name: "backlog_update",
    args: { taskId: 123, heartbeat: true, winch_agent: "agent-a", winch_session: "s1" }, id: 31,
  });
  assert.equal(schemaBad.status, 200, schemaBad.text);
  assert.equal(schemaBad.message.result.isError, true);
  assert.match(schemaBad.message.result.content[0].text, /Invalid arguments/);
  assert.equal(store.approval.list().length, 0);
  assert.equal(store.task.get(task.id).status, "in_progress");

  const limitedSession = await openSession(base, limited);
  const denied = await callTool(base, {
    profileToken: limited, sessionId: limitedSession, name: "backlog_update",
    args: { taskId: task.id, heartbeat: true, winch_agent: "agent-a", winch_session: "s1" }, id: 32,
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.message.error.code, -32003);
  assert.equal(denied.message.error.data.reason, "arg_value_denied");
  assert.equal(store.approval.list().length, 0);

  const done = store.task.create({ storyId: story.id, title: "done", status: "done" });
  const unparkable = await callTool(base, {
    profileToken: worker, sessionId, name: "backlog_update",
    args: { taskId: done.id, heartbeat: true, winch_agent: "agent-a", winch_session: "s1" }, id: 33,
  });
  assert.equal(unparkable.status, 200, unparkable.text);
  assert.equal(unparkable.message.result.isError, true);
  const body = JSON.parse(unparkable.message.result.content[0].text);
  assert.equal(body.code, "approval_target_unparkable");
  assert.equal(store.approval.list().length, 0);
});

test("overlapping HTTP asks share one park and restore only after the last decision", async () => {
  const base = await start({ profiles: ASK_PROFILES });
  const worker = store.mcpToken.add({ profile: "worker" }).token;
  const { task } = seedClaimedTask(store, { agent: "agent-a", session: "s1" });
  const sessionA = await openSession(base, worker);
  const sessionB = await openSession(base, worker);
  const argsA = { taskId: task.id, heartbeat: true, comment: "overlap", winch_agent: "agent-a", winch_session: "s1" };
  const argsB = { ...argsA, winch_session: "s2" };
  const callA = callTool(base, { profileToken: worker, sessionId: sessionA, name: "backlog_update", args: argsA, id: 41 });
  assert.equal(await waitFor(() => store.approval.list({ status: "pending" }).length === 1), true);
  const callB = callTool(base, { profileToken: worker, sessionId: sessionB, name: "backlog_update", args: argsB, id: 42 });
  assert.equal(await waitFor(() => store.approval.list({ status: "pending" }).length === 2), true);
  const [a, b] = store.approval.list({ status: "pending" });
  assert.deepEqual(store.task.get(task.id).state_json.wait.blockers.sort(), [a.id, b.id].sort());

  store.approval.decide({ approvalId: a.id, decision: "denied", decider: "operator" });
  await notifyApprovalDecision({ store, approvalId: a.id, serverId: a.serverId });
  const resA = await callA;
  assert.equal(JSON.parse(resA.message.result.content[0].text).status, "approval_denied");
  assert.equal(store.task.get(task.id).status, "blocked");
  assert.deepEqual(store.task.get(task.id).state_json.wait.blockers, [b.id]);

  store.approval.decide({ approvalId: b.id, decision: "approved", decider: "operator" });
  await notifyApprovalDecision({ store, approvalId: b.id, serverId: b.serverId });
  const resB = await callB;
  assert.notEqual(resB.message.result.isError, true, resB.text);
  assert.equal(store.task.get(task.id).status, "in_progress");
  assert.equal(store.approval.get(b.id).consumedAt != null, true);
});

test("disconnected HTTP call leaves approval pending and a matching retry consumes it", async () => {
  const base = await start({ profiles: ASK_PROFILES });
  const worker = store.mcpToken.add({ profile: "worker" }).token;
  const { task } = seedClaimedTask(store);
  const sessionId = await openSession(base, worker);
  const args = { taskId: task.id, heartbeat: true, winch_agent: "agent-a", winch_session: "s1" };
  const req = requestAbortable(base, {
    profileToken: worker, method: "tools/call", sessionId, id: 51,
    params: { name: "backlog_update", arguments: args },
  });
  assert.equal(await waitFor(() => store.approval.list({ status: "pending" }).length === 1), true);
  const pending = store.approval.list({ status: "pending" })[0];
  req.destroy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(store.approval.get(pending.id).status, "pending");
  assert.equal(store.task.get(task.id).status, "blocked");

  store.approval.decide({ approvalId: pending.id, decision: "approved", decider: "operator" });
  const retrySession = await openSession(base, worker);
  const retry = await callTool(base, {
    profileToken: worker, sessionId: retrySession, name: "backlog_update", args, id: 52,
  });
  assert.equal(retry.status, 200, retry.text);
  assert.notEqual(retry.message.result.isError, true, retry.text);
  assert.equal(store.approval.get(pending.id).consumedAt != null, true);
  assert.equal(store.task.get(task.id).status, "in_progress");
});

test("ask gate polls the epic owner first and an owner verdict at threshold unblocks the HTTP call", async () => {
  const base = await start({ profiles: ASK_PROFILES });
  const worker = store.mcpToken.add({ profile: "worker" }).token;
  const planner = store.mcpToken.add({ profile: "planner" }).token;
  const { task } = seedClaimedTask(store, { createdBy: "planner", epicHarness: "opencode" });
  store.webhook.upsert({
    topic: "dispatch", id: "wh-opencode", harness: "opencode",
    url: "http://127.0.0.1:1/wake", bearer: "tok",
  });
  const workerSession = await openSession(base, worker);
  const plannerSession = await openSession(base, planner);
  const args = { taskId: task.id, heartbeat: true, comment: "owner gate", winch_agent: "agent-a", winch_session: "s1" };
  const callP = callTool(base, { profileToken: worker, sessionId: workerSession, name: "backlog_update", args, id: 111 });
  assert.equal(await waitFor(() => store.approval.list({ status: "pending" }).length === 1), true);
  const pending = store.approval.list({ status: "pending" })[0];
  assert.equal(pending.stage, "owner");
  assert.equal(pending.ownerAgent, "planner");
  assert.equal(pending.ownerHarness, "opencode");
  assert.equal(pending.confidenceThreshold, 0.8);
  assert.ok(pending.expiresAt > pending.requestedAt);
  assert.equal(store.task.get(task.id).status, "blocked");
  assert.equal(store.task.get(pending.hitlItemId).status, "backlog");
  assert.equal(store.task.get(pending.hitlItemId).assignee_agent, "planner");
  const pollAdmission = store.admission.queued("opencode").find((row) => row.item_id === pending.hitlItemId);
  assert.ok(pollAdmission);
  assert.equal(pollAdmission.kind, "poll");

  const listed = await callTool(base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_list",
    args: { winch_agent: "planner", winch_session: "ps1" }, id: 112,
  });
  assert.equal(listed.status, 200, listed.text);
  const listBody = JSON.parse(listed.message.result.content[0].text);
  assert.deepEqual(listBody.polls.map((p) => p.approvalId), [pending.id]);

  const got = await callTool(base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_get",
    args: { itemId: pending.hitlItemId, winch_agent: "planner", winch_session: "ps1" }, id: 113,
  });
  assert.equal(got.status, 200, got.text);
  assert.equal(JSON.parse(got.message.result.content[0].text).poll.stage, "owner");

  const answered = await callTool(base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: pending.id, decision: "approve", confidence: 0.95, note: "owner yes",
      winch_agent: "planner", winch_session: "ps1",
    },
    id: 114,
  });
  assert.equal(answered.status, 200, answered.text);
  assert.notEqual(answered.message.result.isError, true, answered.text);
  const answerBody = JSON.parse(answered.message.result.content[0].text);
  assert.equal(answerBody.final, true);
  assert.equal(answerBody.outcome, "approved");
  assert.equal(answerBody.humanMirror, false);
  assert.equal(answerBody.notify.ok, true);
  assert.equal(answerBody.notify.notified, true);

  const first = await callP;
  assert.equal(first.status, 200, first.text);
  assert.notEqual(first.message.result.isError, true, first.text);
  assert.equal(JSON.parse(first.message.result.content[0].text).task.id, task.id);
  const settled = store.approval.get(pending.id);
  assert.equal(settled.status, "approved");
  assert.equal(settled.stage, "resolved");
  assert.equal(settled.decider, "planner");
  assert.equal(settled.ownerDecision, "approved");
  assert.equal(settled.ownerConfidence, 0.95);
  assert.equal(settled.ownerNote, "owner yes");
  assert.ok(settled.consumedAt > 0);
  assert.equal(store.task.get(pending.hitlItemId).status, "done");
  assert.equal(store.task.get(task.id).status, "in_progress");
});

test("low-confidence owner poll escalates, human resolve mirrors to the owner, and the mirror unblocks HTTP", async () => {
  const base = await start({ profiles: ASK_PROFILES });
  const worker = store.mcpToken.add({ profile: "worker" }).token;
  const planner = store.mcpToken.add({ profile: "planner" }).token;
  const { task } = seedClaimedTask(store, { createdBy: "planner", epicHarness: "opencode" });
  store.webhook.upsert({
    topic: "dispatch", id: "wh-opencode", harness: "opencode",
    url: "http://127.0.0.1:1/wake", bearer: "tok",
  });
  const workerSession = await openSession(base, worker);
  const plannerSession = await openSession(base, planner);
  const args = { taskId: task.id, heartbeat: true, comment: "escalate me", winch_agent: "agent-a", winch_session: "s1" };
  const callP = callTool(base, { profileToken: worker, sessionId: workerSession, name: "backlog_update", args, id: 121 });
  assert.equal(await waitFor(() => store.approval.list({ status: "pending" }).length === 1), true);
  const pending = store.approval.list({ status: "pending" })[0];
  let settled = false;
  callP.then(() => { settled = true; });

  const low = await callTool(base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: pending.id, decision: "approve", confidence: 0.3, note: "not sure",
      winch_agent: "planner", winch_session: "ps1",
    },
    id: 122,
  });
  assert.equal(low.status, 200, low.text);
  const lowBody = JSON.parse(low.message.result.content[0].text);
  assert.equal(lowBody.final, false);
  assert.equal(lowBody.escalated, true);
  assert.equal(lowBody.stage, "human");
  assert.equal("notify" in lowBody, false);
  assert.equal(await waitFor(() => store.approval.get(pending.id).stage === "human"), true);
  assert.equal(store.task.get(pending.hitlItemId).status, "ready");
  assert.equal(store.task.get(pending.hitlItemId).assignee_agent, "human");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false, "low confidence must not resolve the HTTP call");

  const human = store.approval.decide({
    approvalId: pending.id, decision: "approved", decider: "operator", note: "human yes",
  });
  assert.equal(human.mirrorRequired, true);
  assert.equal(store.approval.get(pending.id).stage, "mirror");
  assert.equal(store.task.get(pending.hitlItemId).status, "backlog");
  assert.equal(store.task.get(pending.hitlItemId).assignee_agent, "planner");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false, "a human decision with a routable owner waits for the mirror");

  const mirrored = await callTool(base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: pending.id, decision: "approve", confidence: 0.99, note: "mirrored",
      winch_agent: "planner", winch_session: "ps1",
    },
    id: 123,
  });
  assert.equal(mirrored.status, 200, mirrored.text);
  const mirrorBody = JSON.parse(mirrored.message.result.content[0].text);
  assert.equal(mirrorBody.final, true);
  assert.equal(mirrorBody.humanMirror, true);
  assert.equal(mirrorBody.outcome, "approved");
  assert.equal(mirrorBody.decider, "operator");
  assert.equal(mirrorBody.note, "human yes");
  assert.equal(mirrorBody.notify.ok, true);
  assert.equal(mirrorBody.notify.notified, true);

  const first = await callP;
  assert.equal(first.status, 200, first.text);
  assert.notEqual(first.message.result.isError, true, first.text);
  assert.equal(JSON.parse(first.message.result.content[0].text).task.id, task.id);
  const final = store.approval.get(pending.id);
  assert.equal(final.status, "approved");
  assert.equal(final.stage, "resolved");
  assert.equal(final.humanDecision, "approved");
  assert.equal(final.humanDecider, "operator");
  assert.equal(final.humanNote, "human yes");
  assert.equal(final.ownerDecision, "approved");
  assert.equal(final.ownerConfidence, 0.99);
  assert.equal(final.decider, "operator");
  assert.equal(final.decisionNote, "human yes");
  assert.ok(final.consumedAt > 0);
  assert.equal(store.task.get(pending.hitlItemId).status, "done");
  assert.equal(store.task.get(task.id).status, "in_progress");
});

test("loopback notify endpoint requires runtime bearer and reports waiter outcomes", async () => {
  const base = await start({ profiles: ASK_PROFILES });
  const runtimeRow = store.runtimeEndpoint.list().find((row) => row.id === srv.runtimeId);
  assert.ok(runtimeRow);
  const url = new URL(`${base}/internal/approvals/notify`);
  const post = (headers, body, method = "POST") => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname, port: url.port, path: url.pathname, method,
      headers: { "content-type": "application/json", ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString("utf8") ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null,
      }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  assert.equal((await post({}, { approvalId: "APR-x" })).status, 401);
  assert.equal((await post({ authorization: `Bearer ${BEARER}` }, { approvalId: "APR-x" })).status, 401);
  assert.equal((await post({ authorization: `Bearer ${runtimeRow.token}` }, { approvalId: "APR-x" }, "GET")).status, 405);
  assert.equal((await post({ authorization: `Bearer ${runtimeRow.token}` }, {})).status, 400);
  const noWaiter = await post({ authorization: `Bearer ${runtimeRow.token}` }, { approvalId: "APR-x" });
  assert.equal(noWaiter.status, 200);
  assert.equal(noWaiter.body.notified, false);
  assert.equal(noWaiter.body.waiters, 0);
});


function statusPost(base, { headers = {}, body = JSON.stringify(INIT) } = {}) {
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

const auth = () => ({ authorization: `Bearer ${BEARER}`, "x-winch-harness": "test" });

test("mcp-http rejects a non-local Host before auth", async () => {
  const base = await start();
  assert.equal(await statusPost(base, { headers: { host: "evil.example.com" } }), 403);
  assert.equal(await statusPost(base, { headers: { host: "evil.example.com", ...auth() } }), 403);
});

test("mcp-http rejects a non-local Origin", async () => {
  const base = await start();
  assert.equal(await statusPost(base, { headers: { origin: "http://evil.example.com", ...auth() } }), 403);
  assert.equal(await statusPost(base, { headers: { origin: "http://8.8.8.8", ...auth() } }), 403);
});

test("mcp-http accepts loopback Host and Origin", async () => {
  const base = await start();
  const port = new URL(base).port;
  assert.equal(await statusPost(base, { headers: auth() }), 200);
  assert.equal(await statusPost(base, { headers: { host: `localhost:${port}`, ...auth() } }), 200);
  assert.equal(await statusPost(base, { headers: { origin: `http://127.0.0.1:${port}`, ...auth() } }), 200);
});

test("mcp-http accepts a proxied Host and Origin listed in WINCH_ALLOWED_HOSTS", async () => {
  process.env.WINCH_ALLOWED_HOSTS = "winch.example.com, other.example.org";
  const base = await start();
  assert.equal(await statusPost(base, { headers: { host: "winch.example.com", ...auth() } }), 200);
  assert.equal(await statusPost(base, { headers: { host: "winch.example.com:8443", ...auth() } }), 200);
  assert.equal(await statusPost(base, { headers: { host: "WINCH.example.com.", ...auth() } }), 200);
  assert.equal(await statusPost(base, { headers: { origin: "https://winch.example.com", ...auth() } }), 200);
  assert.equal(
    await statusPost(base, { headers: { host: "other.example.org", origin: "https://other.example.org", ...auth() } }),
    200
  );
});

test("mcp-http allows only exact listed hosts and still checks auth", async () => {
  process.env.WINCH_ALLOWED_HOSTS = "winch.example.com";
  const base = await start();
  assert.equal(await statusPost(base, { headers: { host: "winch.example.com" } }), 401);
  assert.equal(await statusPost(base, { headers: { host: "sub.winch.example.com", ...auth() } }), 403);
  assert.equal(await statusPost(base, { headers: { host: "winch.example.com.evil.example", ...auth() } }), 403);
  assert.equal(await statusPost(base, { headers: { origin: "https://evil.example.com", ...auth() } }), 403);
});
