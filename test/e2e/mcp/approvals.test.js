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
      backlog_drop: {}
    ask:
      backlog_update: true
      backlog_drop: true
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

function seed({ dir, dbPath, home, tasks = 1, artifactChild = false, createdBy = null, epicHarness = null }) {
  mkdirSync(path.join(home, ".winch"), { recursive: true });
  writeFileSync(path.join(home, ".winch", "profiles.yaml"), PROFILES);
  const store = createStore({ dbPath });
  const epic = store.epic.create({ title: "E2E", status: "in_progress", createdBy });
  if (epicHarness) {
    store.db.prepare("UPDATE item_state SET assignee_harness=?, assignee_agent=? WHERE item_id=?")
      .run(epicHarness, createdBy ?? "agent-a", epic.id);
  }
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

async function startServer(t, { home, dbPath }, envOverrides = {}) {
  const port = await freePort();
  const env = { ...baseEnv(home, dbPath), ...envOverrides };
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

function registerDispatchRoute(env, harness) {
  const row = okCli(env, [
    "webhook", "register",
    "--topic", "dispatch",
    "--harness", harness,
    "--url", "http://127.0.0.1:1/wake",
    "--bearer", "owner-route",
  ]);
  assert.equal(row.topic, "dispatch");
  assert.equal(row.harness, harness);
  assert.equal(row.state, "active");
  return row;
}

async function waitForPoll(base, { profileToken, sessionId, agent, session, predicate, timeoutMs = 5000 }) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await callTool(base, {
      profileToken,
      sessionId,
      name: "backlog_poll_list",
      args: { winch_agent: agent, winch_session: session },
      id: 900,
    });
    if (res.status === 200 && !res.message?.result?.isError) {
      const body = toolBody(res);
      const match = body.polls.find(predicate);
      if (match) return { match, polls: body.polls };
      last = body.polls;
    } else {
      last = res.text;
    }
    await sleep(50);
  }
  throw new Error(`approval poll did not appear: ${JSON.stringify(last)}`);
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

test("owner-first journey: epic owner poll approves at threshold and unblocks the HTTP call", async (t) => {
  const f = setup(t, { createdBy: "planner", epicHarness: "test" });
  registerDispatchRoute(f.env, "test");
  const worker = await openToken(f.env, "worker");
  const planner = await openToken(f.env, "planner");
  const srv = await startServer(t, f);
  const workerSession = await openSession(srv.base, worker);
  const plannerSession = await openSession(srv.base, planner);
  const task = f.tasks[0];
  const args = {
    taskId: task.id, heartbeat: true, comment: "owner approve",
    winch_agent: "agent-a", winch_session: "s1",
  };
  const callP = callTool(srv.base, { profileToken: worker, sessionId: workerSession, name: "backlog_update", args, id: 61 });
  const { match: poll } = await waitForPoll(srv.base, {
    profileToken: planner, sessionId: plannerSession, agent: "planner", session: "ps1",
    predicate: (p) => p.targetItemId === task.id && p.stage === "owner",
  });
  assert.equal(poll.ownerAgent, "planner");
  assert.equal(poll.ownerHarness, "test");
  assert.equal(poll.confidenceThreshold, 0.8);
  assert.equal(poll.status, "pending");
  assert.ok(poll.expiresAt > poll.requestedAt);

  assert.equal(okCli(f.env, ["hitl"]).some((r) => r.approvalId === poll.approvalId), false);
  const ownerRow = okCli(f.env, ["hitl", "--status", "owner"]).find((r) => r.approvalId === poll.approvalId);
  assert.ok(ownerRow);
  assert.equal(ownerRow.approval.stage, "owner");
  assert.equal(ownerRow.status, "backlog");
  assert.equal(ownerRow.approval.ownerAgent, "planner");

  const got = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_get",
    args: { itemId: poll.itemId, winch_agent: "planner", winch_session: "ps1" }, id: 62,
  });
  assert.equal(got.status, 200, got.text);
  assert.equal(toolBody(got).poll.approvalId, poll.approvalId);
  assert.equal(toolBody(got).poll.stage, "owner");

  const answered = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "approve", confidence: 0.95, note: "owner ok",
      winch_agent: "planner", winch_session: "ps1",
    },
    id: 63,
  });
  assert.equal(answered.status, 200, answered.text);
  assert.notEqual(answered.message.result.isError, true, answered.text);
  const answerBody = toolBody(answered);
  assert.equal(answerBody.final, true);
  assert.equal(answerBody.escalated, false);
  assert.equal(answerBody.outcome, "approved");
  assert.equal(answerBody.reason, "owner_decision");
  assert.equal(answerBody.humanMirror, false);
  assert.equal(answerBody.decider, "planner");
  assert.equal(answerBody.notify.ok, true);
  assert.equal(answerBody.notify.notified, true);
  assert.equal(answerBody.notify.waiters, 1);

  const res = await callP;
  assert.equal(res.status, 200, res.text);
  assert.notEqual(res.message.result.isError, true, res.text);
  const body = toolBody(res);
  assert.equal(body.ok, true);
  assert.equal(body.task.id, task.id);

  const settled = okCli(f.env, ["hitl", "--status", "approved"]).find((r) => r.approvalId === poll.approvalId);
  assert.ok(settled);
  assert.equal(settled.approval.status, "approved");
  assert.equal(settled.approval.stage, "resolved");
  assert.equal(settled.approval.ownerDecision, "approved");
  assert.equal(settled.approval.ownerConfidence, 0.95);
  assert.equal(settled.approval.ownerNote, "owner ok");
  assert.equal(settled.approval.decider, "planner");
  assert.ok(settled.approval.consumedAt > 0);
  assert.equal(settled.status, "done");
  assert.deepEqual(okCli(f.env, ["hitl"]), []);
});

test("low-confidence escalation and mirror journey: owner escalates, human resolves, owner mirrors and HTTP completes", async (t) => {
  const f = setup(t, { createdBy: "planner", epicHarness: "test" });
  registerDispatchRoute(f.env, "test");
  const worker = await openToken(f.env, "worker");
  const planner = await openToken(f.env, "planner");
  const srv = await startServer(t, f);
  const workerSession = await openSession(srv.base, worker);
  const plannerSession = await openSession(srv.base, planner);
  const task = f.tasks[0];
  const args = {
    taskId: task.id, heartbeat: true, comment: "owner mirror",
    winch_agent: "agent-a", winch_session: "s1",
  };
  const callP = callTool(srv.base, { profileToken: worker, sessionId: workerSession, name: "backlog_update", args, id: 71 });
  const { match: poll } = await waitForPoll(srv.base, {
    profileToken: planner, sessionId: plannerSession, agent: "planner", session: "ps1",
    predicate: (p) => p.targetItemId === task.id && p.stage === "owner",
  });

  const low = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "approve", confidence: 0.3, note: "not sure",
      winch_agent: "planner", winch_session: "ps1",
    },
    id: 72,
  });
  assert.equal(low.status, 200, low.text);
  assert.notEqual(low.message.result.isError, true, low.text);
  const lowBody = toolBody(low);
  assert.equal(lowBody.final, false);
  assert.equal(lowBody.escalated, true);
  assert.equal(lowBody.outcome, "escalated");
  assert.equal(lowBody.reason, "low_confidence");
  assert.equal(lowBody.stage, "human");
  assert.equal("notify" in lowBody, false);
  assert.equal(
    await Promise.race([callP.then(() => true), sleep(150).then(() => false)]),
    false,
    "low confidence must not resolve the HTTP call",
  );

  const { match: humanRow } = await waitForHitl(
    f.env,
    (r) => r.approvalId === poll.approvalId && r.approval?.stage === "human" && r.approval?.status === "pending",
  );
  assert.equal(humanRow.status, "ready");
  assert.equal(humanRow.approval.escalationReason, "low_confidence");
  assert.equal(humanRow.approval.ownerDecision, "approved");
  assert.equal(humanRow.approval.ownerConfidence, 0.3);
  assert.equal(humanRow.approval.ownerNote, "not sure");

  const human = okCli(f.env, ["hitl", "resolve", humanRow.taskId, "--approve", "--note", "human yes"]);
  assert.equal(human.ok, true);
  assert.equal(human.mirrorRequired, true);
  assert.equal(human.stage, "mirror");
  assert.equal(human.decision, "approved");
  assert.equal(human.rewoken.agent, "planner");
  assert.equal(human.rewoken.harness, "test");
  assert.ok(human.rewoken.admissionId);
  assert.equal(human.notified, false);
  assert.equal(human.notify, null);
  assert.equal(human.targetRestored, false);
  assert.equal(
    await Promise.race([callP.then(() => true), sleep(150).then(() => false)]),
    false,
    "a human decision waits for the owner mirror",
  );

  const { match: mirrorPoll } = await waitForPoll(srv.base, {
    profileToken: planner, sessionId: plannerSession, agent: "planner", session: "ps1",
    predicate: (p) => p.approvalId === poll.approvalId && p.stage === "mirror",
  });
  assert.equal(mirrorPoll.humanDecision, "approved");
  assert.match(mirrorPoll.instructions, /human already decided/i);

  const mirrorGot = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_get",
    args: { approvalId: poll.approvalId, winch_agent: "planner", winch_session: "ps1" }, id: 73,
  });
  assert.equal(mirrorGot.status, 200, mirrorGot.text);
  assert.equal(toolBody(mirrorGot).poll.stage, "mirror");
  assert.equal(toolBody(mirrorGot).poll.humanDecision, "approved");

  const conflict = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "deny", confidence: 0.9,
      winch_agent: "planner", winch_session: "ps1",
    },
    id: 74,
  });
  assert.equal(conflict.status, 200, conflict.text);
  assert.equal(conflict.message.result.isError, true);
  assert.match(conflict.message.result.content[0].text, /human decided approved/);

  const mirrored = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "approve", confidence: 0.99, note: "mirrored",
      winch_agent: "planner", winch_session: "ps1",
    },
    id: 75,
  });
  assert.equal(mirrored.status, 200, mirrored.text);
  assert.notEqual(mirrored.message.result.isError, true, mirrored.text);
  const mirrorBody = toolBody(mirrored);
  assert.equal(mirrorBody.final, true);
  assert.equal(mirrorBody.humanMirror, true);
  assert.equal(mirrorBody.outcome, "approved");
  assert.equal(mirrorBody.decider, "operator");
  assert.equal(mirrorBody.note, "human yes");
  assert.equal(mirrorBody.notify.ok, true);
  assert.equal(mirrorBody.notify.notified, true);
  assert.equal(mirrorBody.notify.waiters, 1);

  const res = await callP;
  assert.equal(res.status, 200, res.text);
  assert.notEqual(res.message.result.isError, true, res.text);
  assert.equal(toolBody(res).task.id, task.id);

  const finalRow = okCli(f.env, ["hitl", "--status", "approved"]).find((r) => r.approvalId === poll.approvalId);
  assert.ok(finalRow);
  assert.equal(finalRow.approval.status, "approved");
  assert.equal(finalRow.approval.stage, "resolved");
  assert.equal(finalRow.approval.humanDecision, "approved");
  assert.equal(finalRow.approval.humanDecider, "operator");
  assert.equal(finalRow.approval.humanNote, "human yes");
  assert.equal(finalRow.approval.ownerDecision, "approved");
  assert.equal(finalRow.approval.ownerConfidence, 0.99);
  assert.equal(finalRow.approval.ownerNote, "mirrored");
  assert.equal(finalRow.approval.decider, "operator");
  assert.equal(finalRow.approval.note, "human yes");
  assert.ok(finalRow.approval.consumedAt > 0);
  assert.equal(finalRow.status, "done");
  assert.deepEqual(okCli(f.env, ["hitl"]), []);
});

test("owner TTL journey: an unanswered owner poll expires to human and a missing route finalizes with the human verdict", async (t) => {
  const f = setup(t, { createdBy: "planner", epicHarness: "test" });
  const route = registerDispatchRoute(f.env, "test");
  const worker = await openToken(f.env, "worker");
  const srv = await startServer(t, f, { WINCH_APPROVAL_POLL_TTL_MS: "150" });
  const workerSession = await openSession(srv.base, worker);
  const task = f.tasks[0];
  const args = {
    taskId: task.id, heartbeat: true, comment: "owner ttl",
    winch_agent: "agent-a", winch_session: "s1",
  };
  const callP = callTool(srv.base, { profileToken: worker, sessionId: workerSession, name: "backlog_update", args, id: 81 });
  const { match: humanRow } = await waitForHitl(
    f.env,
    (r) => r.approval?.target === task.id && r.approval?.stage === "human" && r.approval?.status === "pending",
  );
  assert.equal(humanRow.status, "ready");
  assert.equal(humanRow.approval.escalationReason, "ttl");
  assert.equal(humanRow.approval.ownerAgent, "planner");
  assert.equal(humanRow.approval.ownerHarness, "test");
  assert.equal(humanRow.approval.ownerDecision, null);
  assert.equal(humanRow.approval.ownerConfidence, null);
  assert.equal(humanRow.approval.expiresAt, null);
  assert.ok(humanRow.approval.escalatedAt >= humanRow.approval.requestedAt);

  const revoked = okCli(f.env, ["webhook", "revoke", "--topic", "dispatch", "--id", route.id]);
  assert.equal(revoked.revoked, `dispatch/${route.id}`);

  const human = okCli(f.env, ["hitl", "resolve", humanRow.taskId, "--deny", "--note", "ttl no"]);
  assert.equal(human.ok, true);
  assert.equal(human.mirrorRequired, false);
  assert.equal(human.rewoken, null);
  assert.equal(human.stage, "resolved");
  assert.equal(human.decision, "denied");
  assert.equal(human.decider, "operator");
  assert.equal(human.note, "ttl no");
  assert.equal(human.targetRestored, true);
  assert.equal(human.notified, true);
  assert.equal(human.notify.ok, true);
  assert.equal(human.notify.notified, true);
  assert.equal(human.notify.waiters, 1);

  const res = await callP;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.message.result.isError, true);
  const body = toolBody(res);
  assert.equal(body.status, "approval_denied");
  assert.equal(body.approvalId, humanRow.approvalId);
  assert.equal(body.decision, "denied");
  assert.equal(body.decider, "operator");
  assert.equal(body.note, "ttl no");

  const targetRead = await callTool(srv.base, {
    profileToken: worker, sessionId: workerSession, name: "backlog_get",
    args: { id: task.id, winch_agent: "agent-a", winch_session: "s1" }, id: 82,
  });
  assert.equal(targetRead.status, 200, targetRead.text);
  assert.equal(toolBody(targetRead).task.status, "in_progress");
  const finalRow = okCli(f.env, ["hitl", "--status", "denied"]).find((r) => r.approvalId === humanRow.approvalId);
  assert.ok(finalRow);
  assert.equal(finalRow.status, "cancelled");
  assert.equal(finalRow.approval.status, "denied");
  assert.equal(finalRow.approval.stage, "resolved");
  assert.equal(finalRow.approval.escalationReason, "ttl");
  assert.equal(finalRow.approval.ownerAgent, "planner");
  assert.equal(finalRow.approval.humanDecision, "denied");
  assert.equal(finalRow.approval.humanDecider, "operator");
  assert.equal(finalRow.approval.humanNote, "ttl no");
  assert.equal(finalRow.approval.decider, "operator");
  assert.equal(finalRow.approval.note, "ttl no");
  assert.deepEqual(okCli(f.env, ["hitl"]), []);
});

test("explicit owner escalation journey: escalate defers without confidence, human denies, owner mirrors denial", async (t) => {
  const f = setup(t, { createdBy: "planner", epicHarness: "test" });
  registerDispatchRoute(f.env, "test");
  const worker = await openToken(f.env, "worker");
  const planner = await openToken(f.env, "planner");
  const srv = await startServer(t, f);
  const workerSession = await openSession(srv.base, worker);
  const plannerSession = await openSession(srv.base, planner);
  const task = f.tasks[0];
  const callP = callTool(srv.base, {
    profileToken: worker, sessionId: workerSession, name: "backlog_update",
    args: {
      taskId: task.id, heartbeat: true, comment: "explicit escalate",
      winch_agent: "agent-a", winch_session: "s1",
    },
    id: 91,
  });
  const { match: poll } = await waitForPoll(srv.base, {
    profileToken: planner, sessionId: plannerSession, agent: "planner", session: "ps1",
    predicate: (p) => p.targetItemId === task.id && p.stage === "owner",
  });
  const escalated = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "escalate", note: "human must confirm scope",
      winch_agent: "planner", winch_session: "ps1",
    },
    id: 92,
  });
  assert.equal(escalated.status, 200, escalated.text);
  assert.notEqual(escalated.message.result.isError, true, escalated.text);
  const escBody = toolBody(escalated);
  assert.equal(escBody.final, false);
  assert.equal(escBody.escalated, true);
  assert.equal(escBody.outcome, "escalated");
  assert.equal(escBody.reason, "owner_escalated");
  assert.equal(escBody.stage, "human");
  assert.equal(escBody.ownerDecision, null);
  assert.equal(escBody.confidence, null);
  assert.equal(escBody.note, null);
  assert.equal("notify" in escBody, false);
  assert.equal(
    await Promise.race([callP.then(() => true), sleep(150).then(() => false)]),
    false,
    "explicit escalation must wait for a human",
  );

  const { match: humanRow } = await waitForHitl(
    f.env,
    (r) => r.approvalId === poll.approvalId && r.approval?.stage === "human" && r.approval?.status === "pending",
  );
  assert.equal(humanRow.status, "ready");
  assert.equal(humanRow.approval.escalationReason, "owner_escalated");
  assert.equal(humanRow.approval.ownerDecision, null);
  assert.equal(humanRow.approval.ownerConfidence, null);
  assert.equal(humanRow.approval.ownerNote, "human must confirm scope");

  const human = okCli(f.env, ["hitl", "resolve", humanRow.taskId, "--deny", "--note", "human no"]);
  assert.equal(human.ok, true);
  assert.equal(human.mirrorRequired, true);
  assert.equal(human.stage, "mirror");
  assert.equal(human.decision, "denied");

  const { match: mirrorPoll } = await waitForPoll(srv.base, {
    profileToken: planner, sessionId: plannerSession, agent: "planner", session: "ps1",
    predicate: (p) => p.approvalId === poll.approvalId && p.stage === "mirror",
  });
  assert.equal(mirrorPoll.humanDecision, "denied");

  const mirrored = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "deny", confidence: 0.99,
      note: "mirrored human denial", winch_agent: "planner", winch_session: "ps1",
    },
    id: 93,
  });
  assert.equal(mirrored.status, 200, mirrored.text);
  assert.notEqual(mirrored.message.result.isError, true, mirrored.text);
  const mirrorBody = toolBody(mirrored);
  assert.equal(mirrorBody.final, true);
  assert.equal(mirrorBody.humanMirror, true);
  assert.equal(mirrorBody.outcome, "denied");
  assert.equal(mirrorBody.decider, "operator");
  assert.equal(mirrorBody.note, "human no");

  const res = await callP;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.message.result.isError, true);
  const deniedBody = toolBody(res);
  assert.equal(deniedBody.status, "approval_denied");
  assert.equal(deniedBody.decider, "operator");
  assert.equal(deniedBody.note, "human no");

  const finalRow = okCli(f.env, ["hitl", "--status", "denied"]).find((r) => r.approvalId === poll.approvalId);
  assert.ok(finalRow);
  assert.equal(finalRow.status, "cancelled");
  assert.equal(finalRow.approval.status, "denied");
  assert.equal(finalRow.approval.stage, "resolved");
  assert.equal(finalRow.approval.escalationReason, "owner_escalated");
  assert.equal(finalRow.approval.humanDecision, "denied");
  assert.equal(finalRow.approval.decider, "operator");
  assert.equal(finalRow.approval.note, "human no");
  assert.deepEqual(okCli(f.env, ["hitl"]), []);
});

test("risk gate journey: an owner-approved destructive drop waits for a human and stays blocked when the human denies", async (t) => {
  const f = setup(t, { createdBy: "planner", epicHarness: "test" });
  registerDispatchRoute(f.env, "test");
  const worker = await openToken(f.env, "worker");
  const planner = await openToken(f.env, "planner");
  const store = createStore({ dbPath: f.dbPath });
  const dropTask = store.task.create({
    storyId: f.story.id, title: "Drop candidate", status: "ready",
    assigned: "agent-a", assigneeHarness: "test",
  });
  store.close();
  const srv = await startServer(t, f);
  const workerSession = await openSession(srv.base, worker);
  const plannerSession = await openSession(srv.base, planner);
  const callP = callTool(srv.base, {
    profileToken: worker, sessionId: workerSession, name: "backlog_drop",
    args: {
      id: dropTask.id, reason: "e2e risk gate",
      winch_agent: "agent-a", winch_session: "s1",
    },
    id: 101,
  });
  const { match: poll } = await waitForPoll(srv.base, {
    profileToken: planner, sessionId: plannerSession, agent: "planner", session: "ps1",
    predicate: (p) => p.targetItemId === dropTask.id && p.stage === "owner",
  });
  const ownerAnswered = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "approve", confidence: 0.99,
      note: "owner approves drop", winch_agent: "planner", winch_session: "ps1",
    },
    id: 102,
  });
  assert.equal(ownerAnswered.status, 200, ownerAnswered.text);
  assert.notEqual(ownerAnswered.message.result.isError, true, ownerAnswered.text);
  const ownerBody = toolBody(ownerAnswered);
  assert.equal(ownerBody.final, false);
  assert.equal(ownerBody.escalated, true);
  assert.equal(ownerBody.outcome, "escalated");
  assert.equal(ownerBody.reason, "risk_gate");
  assert.equal(ownerBody.stage, "human");
  assert.equal(ownerBody.ownerDecision, "approved");
  assert.equal(ownerBody.confidence, 0.99);
  assert.deepEqual(ownerBody.risk, { level: "destructive", flags: ["drop"], requiresHuman: true });
  assert.equal("notify" in ownerBody, false);
  assert.equal(
    await Promise.race([callP.then(() => true), sleep(150).then(() => false)]),
    false,
    "the risk gate must wait for a human before the destructive tool runs",
  );

  const { match: humanRow } = await waitForHitl(
    f.env,
    (r) => r.approvalId === poll.approvalId && r.approval?.stage === "human" && r.approval?.status === "pending",
  );
  assert.equal(humanRow.status, "ready");
  assert.equal(humanRow.approval.escalationReason, "risk_gate");
  assert.equal(humanRow.approval.ownerDecision, "approved");
  assert.equal(humanRow.approval.ownerConfidence, 0.99);

  const human = okCli(f.env, ["hitl", "resolve", humanRow.taskId, "--deny", "--note", "human rejects drop"]);
  assert.equal(human.ok, true);
  assert.equal(human.mirrorRequired, true);
  assert.equal(human.stage, "mirror");
  assert.equal(human.decision, "denied");

  const { match: mirrorPoll } = await waitForPoll(srv.base, {
    profileToken: planner, sessionId: plannerSession, agent: "planner", session: "ps1",
    predicate: (p) => p.approvalId === poll.approvalId && p.stage === "mirror",
  });
  assert.equal(mirrorPoll.humanDecision, "denied");

  const mirrored = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "deny", confidence: 0.99,
      note: "mirrored human denial", winch_agent: "planner", winch_session: "ps1",
    },
    id: 103,
  });
  assert.equal(mirrored.status, 200, mirrored.text);
  assert.notEqual(mirrored.message.result.isError, true, mirrored.text);
  const mirrorBody = toolBody(mirrored);
  assert.equal(mirrorBody.final, true);
  assert.equal(mirrorBody.humanMirror, true);
  assert.equal(mirrorBody.outcome, "denied");
  assert.equal(mirrorBody.decider, "operator");
  assert.equal(mirrorBody.note, "human rejects drop");

  const res = await callP;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.message.result.isError, true);
  const deniedBody = toolBody(res);
  assert.equal(deniedBody.status, "approval_denied");
  assert.equal(deniedBody.approvalId, poll.approvalId);
  assert.equal(deniedBody.decider, "operator");
  assert.equal(deniedBody.note, "human rejects drop");

  const targetRead = await callTool(srv.base, {
    profileToken: worker, sessionId: workerSession, name: "backlog_get",
    args: { id: dropTask.id, winch_agent: "agent-a", winch_session: "s1" }, id: 104,
  });
  assert.equal(targetRead.status, 200, targetRead.text);
  assert.equal(toolBody(targetRead).task.status, "ready");

  const finalRow = okCli(f.env, ["hitl", "--status", "denied"]).find((r) => r.approvalId === poll.approvalId);
  assert.ok(finalRow);
  assert.equal(finalRow.status, "cancelled");
  assert.equal(finalRow.approval.status, "denied");
  assert.equal(finalRow.approval.stage, "resolved");
  assert.equal(finalRow.approval.escalationReason, "risk_gate");
  assert.equal(finalRow.approval.humanDecision, "denied");
  assert.equal(finalRow.approval.humanDecider, "operator");
  assert.equal(finalRow.approval.humanNote, "human rejects drop");
  assert.equal(finalRow.approval.ownerDecision, "denied");
  assert.equal(finalRow.approval.ownerConfidence, 0.99);
  assert.equal(finalRow.approval.ownerNote, "mirrored human denial");
  assert.equal(finalRow.approval.decider, "operator");
  assert.equal(finalRow.approval.note, "human rejects drop");
  assert.deepEqual(okCli(f.env, ["hitl"]), []);
});

test("risk gate approve journey: human approval mirrors to the owner and only then executes the approved drop", async (t) => {
  const f = setup(t, { createdBy: "planner", epicHarness: "test" });
  registerDispatchRoute(f.env, "test");
  const worker = await openToken(f.env, "worker");
  const planner = await openToken(f.env, "planner");
  const seedStore = createStore({ dbPath: f.dbPath });
  const dropTask = seedStore.task.create({
    storyId: f.story.id, title: "Drop candidate approve", status: "ready",
    assigned: "agent-a", assigneeHarness: "test",
  });
  seedStore.close();
  const srv = await startServer(t, f);
  const workerSession = await openSession(srv.base, worker);
  const plannerSession = await openSession(srv.base, planner);
  const callP = callTool(srv.base, {
    profileToken: worker, sessionId: workerSession, name: "backlog_drop",
    args: {
      id: dropTask.id, reason: "e2e risk approve",
      winch_agent: "agent-a", winch_session: "s1",
    },
    id: 111,
  });
  const { match: poll } = await waitForPoll(srv.base, {
    profileToken: planner, sessionId: plannerSession, agent: "planner", session: "ps1",
    predicate: (p) => p.targetItemId === dropTask.id && p.stage === "owner",
  });
  const ownerAnswered = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "approve", confidence: 0.99,
      note: "owner approves drop", winch_agent: "planner", winch_session: "ps1",
    },
    id: 112,
  });
  assert.equal(ownerAnswered.status, 200, ownerAnswered.text);
  const ownerBody = toolBody(ownerAnswered);
  assert.equal(ownerBody.final, false);
  assert.equal(ownerBody.reason, "risk_gate");
  assert.equal(ownerBody.stage, "human");
  assert.equal(
    await Promise.race([callP.then(() => true), sleep(150).then(() => false)]),
    false,
    "human approval must precede the destructive drop",
  );

  const { match: humanRow } = await waitForHitl(
    f.env,
    (r) => r.approvalId === poll.approvalId && r.approval?.stage === "human" && r.approval?.status === "pending",
  );
  const human = okCli(f.env, ["hitl", "resolve", humanRow.taskId, "--approve", "--note", "human accepts drop"]);
  assert.equal(human.ok, true);
  assert.equal(human.mirrorRequired, true);
  assert.equal(human.stage, "mirror");
  assert.equal(human.decision, "approved");
  assert.equal(
    await Promise.race([callP.then(() => true), sleep(150).then(() => false)]),
    false,
    "the accepted drop still waits for the owner mirror",
  );

  const { match: mirrorPoll } = await waitForPoll(srv.base, {
    profileToken: planner, sessionId: plannerSession, agent: "planner", session: "ps1",
    predicate: (p) => p.approvalId === poll.approvalId && p.stage === "mirror",
  });
  assert.equal(mirrorPoll.humanDecision, "approved");
  const mirrored = await callTool(srv.base, {
    profileToken: planner, sessionId: plannerSession, name: "backlog_poll_answer",
    args: {
      approvalId: poll.approvalId, decision: "approve", confidence: 0.99,
      note: "mirrored human approval", winch_agent: "planner", winch_session: "ps1",
    },
    id: 113,
  });
  assert.equal(mirrored.status, 200, mirrored.text);
  assert.notEqual(mirrored.message.result.isError, true, mirrored.text);
  const mirrorBody = toolBody(mirrored);
  assert.equal(mirrorBody.final, true);
  assert.equal(mirrorBody.humanMirror, true);
  assert.equal(mirrorBody.outcome, "approved");
  assert.equal(mirrorBody.decider, "operator");
  assert.equal(mirrorBody.note, "human accepts drop");

  const res = await callP;
  assert.equal(res.status, 200, res.text);
  assert.notEqual(res.message.result.isError, true, res.text);
  const body = toolBody(res);
  assert.equal(body.ok, true);
  assert.equal(body.dropped.kind, "task");
  assert.equal(body.dropped.id, dropTask.id);

  const verify = createStore({ dbPath: f.dbPath });
  const target = verify.item.get(dropTask.id, { includeDeleted: true });
  const approval = verify.approval.get(poll.approvalId);
  verify.close();
  assert.equal(target.status, "cancelled");
  assert.ok(target.deleted_at > 0);
  assert.equal(approval.status, "approved");
  assert.equal(approval.stage, "resolved");
  assert.equal(approval.escalationReason, "risk_gate");
  assert.equal(approval.humanDecision, "approved");
  assert.equal(approval.humanDecider, "operator");
  assert.equal(approval.humanNote, "human accepts drop");
  assert.equal(approval.ownerDecision, "approved");
  assert.equal(approval.ownerConfidence, 0.99);
  assert.equal(approval.ownerNote, "mirrored human approval");
  assert.equal(approval.decider, "operator");
  assert.equal(approval.decisionNote, "human accepts drop");
  assert.ok(approval.consumedAt > 0);
  assert.deepEqual(okCli(f.env, ["hitl"]), []);
});
