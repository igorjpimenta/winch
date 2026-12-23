import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { createStore } from "../../../src/store/index.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const BIN = path.join(ROOT, "bin", "winch.js");
const NODE = process.execPath;
const BEARER = "e2e-bearer";

const PROFILES = `profiles:
  worker:
    tools:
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
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function baseEnv(home, dbPath) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    WINCH_DB: dbPath,
    WINCH_BEARER: BEARER,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
  };
}

function runCli(env, args) {
  const r = spawnSync(NODE, [BIN, ...args], { encoding: "utf8", env, timeout: 15000 });
  return { code: r.status ?? 1, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

function okCli(env, args) {
  const r = runCli(env, args);
  assert.equal(r.code, 0, `${args.join(" ")} exited ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  return r.stdout ? JSON.parse(r.stdout) : null;
}

function seed({ dir, dbPath, home, tasks = 1, artifactChild = false }) {
  mkdirSync(path.join(home, ".winch"), { recursive: true });
  writeFileSync(path.join(home, ".winch", "profiles.yaml"), PROFILES);
  const store = createStore({ dbPath });
  const epic = store.epic.create({ title: "E2E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S2E", status: "in_progress" });
  const made = [];
  for (let i = 0; i < tasks; i++) {
    const task = store.task.create({
      storyId: story.id, title: `T${i + 1}`, status: "ready",
      assigned: "agent-a", assigneeHarness: "test",
    });
    store.task.claim({ id: task.id, agentId: "agent-a", harness: "test", session: "s1" });
    made.push(task);
  }
  const doneTask = store.task.create({ storyId: story.id, title: "Done", status: "done" });
  let hitlChild = null;
  if (artifactChild) {
    const reviewParent = store.task.create({
      storyId: story.id, title: "Review parent", status: "ready",
      assigned: "agent-b", assigneeHarness: "test",
    });
    hitlChild = store.task.create({
      storyId: story.id,
      title: "Review",
      status: "ready",
      assigned: "human",
      assigneeHarness: "human_in_the_loop",
      executionKind: "gate",
      childKey: "hitl:release:e2e",
    });
    store.dep.addRaw({ fromId: reviewParent.id, toId: hitlChild.id });
  }
  store.close();
  return { epic, story, tasks: made, doneTask, hitlChild };
}

async function startServer(t, { home, dbPath }) {
  const port = await freePort();
  const env = baseEnv(home, dbPath);
  const child = spawn(NODE, [BIN, "serve", "--mcp", "http", "--port", String(port), "--host", "127.0.0.1"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  let exited = false;
  child.once("exit", () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 8000;
  for (;;) {
    if (exited) throw new Error(`mcp server exited early\n${stderr}`);
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch {}
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`mcp server did not become healthy\n${stderr}`);
    }
    await sleep(25);
  }
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(1500)]);
    }
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  return { base, port, child, stderr: () => stderr };
}

function setup(t, opts = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-approval-e2e-"));
  const home = path.join(dir, "home");
  const dbPath = path.join(dir, "store.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seeded = seed({ dir, home, dbPath, ...opts });
  const env = baseEnv(home, dbPath);
  return { dir, home, dbPath, env, ...seeded };
}

function rpcRaw(base, { token, profileToken, method, params = {}, sessionId = null, id = 1, body = undefined }) {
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
        authorization: `Bearer ${BEARER}`,
        "x-winch-harness": "test",
        ...(profileToken ? { "x-winch-profile-token": profileToken } : {}),
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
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

async function openSession(base, profileToken) {
  const init = await rpcRaw(base, {
    profileToken,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "1" } },
    id: 1,
  });
  assert.equal(init.status, 200, init.text);
  const sessionId = init.headers["mcp-session-id"];
  assert.ok(sessionId);
  const ready = await rpcRaw(base, {
    profileToken,
    sessionId,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.ok(ready.status === 202 || ready.status === 200);
  return sessionId;
}

function callTool(base, { profileToken, sessionId, name, args = {}, id = 3 }) {
  return rpcRaw(base, {
    profileToken,
    sessionId,
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

function toolBody(res) {
  return JSON.parse(res.message.result.content[0].text);
}

async function waitForHitl(env, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    last = okCli(env, ["hitl"]);
    const match = last.find(predicate);
    if (match) return { match, rows: last };
    await sleep(50);
  }
  throw new Error(`approval did not appear in winch hitl: ${JSON.stringify(last)}`);
}

async function openToken(env, profile = "worker") {
  return okCli(env, ["profile", "token", "add", "--profile", profile]).token;
}

test("approve journey: HTTP call blocks, winch hitl lists approval, resolve approves and handler runs once", async (t) => {
  const f = setup(t);
  const worker = await openToken(f.env);
  const srv = await startServer(t, f);
  const sessionId = await openSession(srv.base, worker);
  const task = f.tasks[0];
  const args = { taskId: task.id, heartbeat: true, comment: "e2e approve", winch_agent: "agent-a", winch_session: "s1" };
  const callP = callTool(srv.base, { profileToken: worker, sessionId, name: "backlog_update", args, id: 11 });
  const { match: row } = await waitForHitl(f.env, (r) => r.approval?.target === task.id && r.approval?.status === "pending");
  assert.equal(row.approval.tool, "backlog_update");
  assert.deepEqual(row.approval.origin, { harness: "test", agent: "agent-a", session: "s1" });
  assert.equal(row.status, "ready");
  assert.equal(row.approvalId.startsWith("APR-"), true);

  const resolved = okCli(f.env, ["hitl", "resolve", row.taskId, "--approve", "--note", "ship it"]);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.approvalId, row.approvalId);
  assert.equal(resolved.decision, "approved");
  assert.equal(resolved.notify.ok, true);
  assert.equal(resolved.notify.notified, true);
  assert.equal(resolved.notify.waiters, 1);

  const res = await callP;
  assert.equal(res.status, 200, res.text);
  assert.notEqual(res.message.result.isError, true, res.text);
  const body = toolBody(res);
  assert.equal(body.ok, true);
  assert.equal(body.task.id, task.id);

  const approved = okCli(f.env, ["hitl", "--status", "approved"]);
  const settled = approved.find((r) => r.taskId === row.taskId);
  assert.equal(settled.approval.status, "approved");
  assert.equal(settled.approval.decider, "operator");
  assert.equal(settled.approval.note, "ship it");
  assert.ok(settled.approval.consumedAt > 0);
  assert.equal(settled.status, "done");
  assert.deepEqual(okCli(f.env, ["hitl"]), []);
});

test("deny journey: CLI deny returns approval_denied with decision details and restores target", async (t) => {
  const f = setup(t);
  const worker = await openToken(f.env);
  const srv = await startServer(t, f);
  const sessionId = await openSession(srv.base, worker);
  const task = f.tasks[0];
  const args = { taskId: task.id, heartbeat: true, comment: "e2e deny", winch_agent: "agent-a", winch_session: "s1" };
  const callP = callTool(srv.base, { profileToken: worker, sessionId, name: "backlog_update", args, id: 21 });
  const { match: row } = await waitForHitl(f.env, (r) => r.approval?.target === task.id && r.approval?.status === "pending");
  const resolved = okCli(f.env, ["hitl", "resolve", row.taskId, "--deny", "--note", "too risky"]);
  assert.equal(resolved.decision, "denied");
  assert.equal(resolved.task.status, "cancelled");
  assert.equal(resolved.targetRestored, true);

  const res = await callP;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.message.result.isError, true);
  const body = toolBody(res);
  assert.equal(body.status, "approval_denied");
  assert.equal(body.approvalId, row.approvalId);
  assert.equal(body.decision, "denied");
  assert.equal(body.decider, "operator");
  assert.equal(body.note, "too risky");

  const targetRead = await callTool(srv.base, {
    profileToken: worker, sessionId, name: "backlog_get", args: { id: task.id, winch_agent: "agent-a", winch_session: "s1" }, id: 22,
  });
  assert.equal(targetRead.status, 200, targetRead.text);
  const target = toolBody(targetRead);
  assert.equal(target.task.status, "in_progress");
  assert.equal(target.task.assigned, "agent-a");
  const denied = okCli(f.env, ["hitl", "--status", "denied"]);
  assert.equal(denied.find((r) => r.taskId === row.taskId).approval.status, "denied");
});

test("duplicate and overlap journey: duplicate returns approval_pending, overlapping asks park once and restore after last decision", async (t) => {
  const f = setup(t);
  const worker = await openToken(f.env);
  const srv = await startServer(t, f);
  const sessionA = await openSession(srv.base, worker);
  const sessionB = await openSession(srv.base, worker);
  const task = f.tasks[0];
  const argsA = { taskId: task.id, heartbeat: true, comment: "overlap", winch_agent: "agent-a", winch_session: "s1" };
  const argsB = { ...argsA, winch_session: "s2" };
  const callA = callTool(srv.base, { profileToken: worker, sessionId: sessionA, name: "backlog_update", args: argsA, id: 31 });
  const { match: first } = await waitForHitl(f.env, (r) => r.approval?.target === task.id && r.approval?.status === "pending");

  const dup = await callTool(srv.base, { profileToken: worker, sessionId: sessionA, name: "backlog_update", args: argsA, id: 32 });
  assert.equal(dup.status, 200, dup.text);
  assert.equal(dup.message.result.isError, true);
  const dupBody = toolBody(dup);
  assert.equal(dupBody.status, "approval_pending");
  assert.equal(dupBody.approvalId, first.approvalId);
  assert.equal(dupBody.hitlItemId, first.taskId);

  const callB = callTool(srv.base, { profileToken: worker, sessionId: sessionB, name: "backlog_update", args: argsB, id: 33 });
  const { rows } = await waitForHitl(f.env, (r) => r.approval?.target === task.id && r.approval?.status === "pending" && r.taskId !== first.taskId);
  assert.equal(rows.filter((r) => r.approval?.target === task.id).length, 2);
  const second = rows.find((r) => r.approval?.target === task.id && r.taskId !== first.taskId);

  okCli(f.env, ["hitl", "resolve", first.taskId, "--deny"]);
  const deniedA = await callA;
  assert.equal(toolBody(deniedA).status, "approval_denied");
  const targetBlocked = await callTool(srv.base, {
    profileToken: worker, sessionId: sessionA, name: "backlog_get", args: { id: task.id, winch_agent: "agent-a", winch_session: "s1" }, id: 34,
  });
  assert.equal(toolBody(targetBlocked).task.status, "blocked");
  assert.equal(okCli(f.env, ["hitl"]).filter((r) => r.approval?.target === task.id).length, 1);

  okCli(f.env, ["hitl", "resolve", second.taskId, "--approve"]);
  const approvedB = await callB;
  assert.equal(approvedB.status, 200, approvedB.text);
  assert.notEqual(approvedB.message.result.isError, true, approvedB.text);
  assert.equal(toolBody(approvedB).ok, true);
  const targetAfter = await callTool(srv.base, {
    profileToken: worker, sessionId: sessionA, name: "backlog_get", args: { id: task.id, winch_agent: "agent-a", winch_session: "s1" }, id: 35,
  });
  assert.equal(toolBody(targetAfter).task.status, "in_progress");
  assert.equal(okCli(f.env, ["hitl"]).filter((r) => r.approval?.target === task.id).length, 0);
});

test("disconnect and retry journey: approved offline row stays in_progress until matching retry consumes once", async (t) => {
  const f = setup(t);
  const worker = await openToken(f.env);
  const srv = await startServer(t, f);
  const sessionId = await openSession(srv.base, worker);
  const task = f.tasks[0];
  const args = { taskId: task.id, heartbeat: true, winch_agent: "agent-a", winch_session: "s1" };
  const req = http.request({
    hostname: "127.0.0.1",
    port: srv.port,
    path: "/mcp",
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${BEARER}`,
      "x-winch-harness": "test",
      "x-winch-profile-token": worker,
      "mcp-session-id": sessionId,
    },
  });
  req.on("error", () => {});
  req.end(JSON.stringify({ jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "backlog_update", arguments: args } }));
  const { match: row } = await waitForHitl(f.env, (r) => r.approval?.target === task.id && r.approval?.status === "pending");
  req.destroy();
  await sleep(100);

  const resolved = okCli(f.env, ["hitl", "resolve", row.taskId, "--approve"]);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.notify.ok, true);
  assert.equal(resolved.notify.notified, false);
  assert.equal(resolved.notify.reason, "no_waiter");
  const waiting = okCli(f.env, ["hitl", "--status", "approved"]).find((r) => r.taskId === row.taskId);
  assert.equal(waiting.approval.status, "approved");
  assert.equal(waiting.status, "in_progress");
  assert.equal(waiting.approval.consumedAt, null);

  const retrySession = await openSession(srv.base, worker);
  const retry = await callTool(srv.base, {
    profileToken: worker, sessionId: retrySession, name: "backlog_update", args, id: 42,
  });
  assert.equal(retry.status, 200, retry.text);
  assert.notEqual(retry.message.result.isError, true, retry.text);
  assert.equal(toolBody(retry).ok, true);
  const done = okCli(f.env, ["hitl", "--status", "done"]).find((r) => r.taskId === row.taskId);
  assert.equal(done.status, "done");
  assert.ok(done.approval.consumedAt > 0);

  const again = runCli(f.env, ["hitl", "resolve", row.taskId, "--approve"]);
  assert.equal(again.code, 1);
  const err = JSON.parse(again.stderr);
  assert.equal(err.reason, "already_decided");
  assert.equal(err.approvalId, row.approvalId);
});

test("boundaries journey: profile deny and schema precede ask, unparkable targets reject, CLI flags are strict", async (t) => {
  const f = setup(t, { artifactChild: true });
  const worker = await openToken(f.env, "worker");
  const limited = await openToken(f.env, "limited");
  const srv = await startServer(t, f);
  const task = f.tasks[0];
  const workerSession = await openSession(srv.base, worker);
  const limitedSession = await openSession(srv.base, limited);

  const denied = await callTool(srv.base, {
    profileToken: limited,
    sessionId: limitedSession,
    name: "backlog_update",
    args: { taskId: task.id, heartbeat: true, winch_agent: "agent-a", winch_session: "s1" },
    id: 51,
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.message.error.code, -32003);
  assert.equal(denied.message.error.data.reason, "arg_value_denied");

  const schemaBad = await callTool(srv.base, {
    profileToken: worker,
    sessionId: workerSession,
    name: "backlog_update",
    args: { taskId: 123, heartbeat: true, winch_agent: "agent-a", winch_session: "s1" },
    id: 52,
  });
  assert.equal(schemaBad.status, 200);
  assert.equal(schemaBad.message.result.isError, true);
  assert.match(schemaBad.message.result.content[0].text, /Invalid arguments/);

  const initialApprovals = okCli(f.env, ["hitl"]).filter((r) => r.approval);
  assert.deepEqual(initialApprovals, []);

  const callP = callTool(srv.base, {
    profileToken: worker,
    sessionId: workerSession,
    name: "backlog_update",
    args: { taskId: task.id, heartbeat: true, comment: "flags", winch_agent: "agent-a", winch_session: "s1" },
    id: 53,
  });
  const { match: row } = await waitForHitl(f.env, (r) => r.approval?.target === task.id && r.approval?.status === "pending");

  const missingFlag = runCli(f.env, ["hitl", "resolve", row.taskId]);
  assert.equal(missingFlag.code, 2);
  assert.equal(JSON.parse(missingFlag.stderr).reason, "decision_required");
  const conflict = runCli(f.env, ["hitl", "resolve", row.taskId, "--approve", "--deny"]);
  assert.equal(conflict.code, 2);
  assert.equal(JSON.parse(conflict.stderr).reason, "flag_conflict");
  const artifactFlag = runCli(f.env, ["hitl", "resolve", f.hitlChild.id, "--approve"]);
  assert.equal(artifactFlag.code, 2);
  assert.equal(JSON.parse(artifactFlag.stderr).reason, "flags_not_allowed");

  const artifactNote = okCli(f.env, ["hitl", "resolve", f.hitlChild.id, "--note", "reviewed"]);
  assert.equal(artifactNote.ok, true);
  assert.equal(artifactNote.task.status, "done");

  const deniedRow = okCli(f.env, ["hitl", "resolve", row.taskId, "--deny", "--note", "no"]);
  assert.equal(deniedRow.decision, "denied");
  const deniedCall = await callP;
  assert.equal(toolBody(deniedCall).status, "approval_denied");
  const secondResolve = runCli(f.env, ["hitl", "resolve", row.taskId, "--deny"]);
  assert.equal(secondResolve.code, 1);
  assert.equal(JSON.parse(secondResolve.stderr).reason, "already_decided");

  const unparkable = await callTool(srv.base, {
    profileToken: worker,
    sessionId: workerSession,
    name: "backlog_update",
    args: { taskId: f.doneTask.id, heartbeat: true, winch_agent: "agent-a", winch_session: "s1" },
    id: 54,
  });
  assert.equal(unparkable.status, 200, unparkable.text);
  assert.equal(unparkable.message.result.isError, true);
  assert.equal(toolBody(unparkable).code, "approval_target_unparkable");
  assert.equal(okCli(f.env, ["hitl"]).filter((r) => r.approval?.target === task.id).length, 0);
});
