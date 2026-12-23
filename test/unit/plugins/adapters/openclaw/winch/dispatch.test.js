import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createWakeGuard, postSettle, recoverOnce, registerReceiver, resumePrompt, sessionContext, sessionCwd, workspaceCwd } from "../../../../../../plugins/adapters/openclaw/winch/dispatch.js";

test("recoverOnce wakes resume and start rows once", async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/capabilities/workspace")) {
      res.end(JSON.stringify({ name: "workspace", enabled: true, data: { state: "active", path: "/tmp/ws/TASK-2", since: 1, exists: true } }));
      return;
    }
    res.end(JSON.stringify({
      resume: [{ task: { id: "TASK-1", assignee_agent: "worker" }, attemptId: "a1" }],
      start: [{ admissionId: "ADM-1", itemId: "TASK-2", agent: "worker", kind: "task", attemptNo: 1, capabilities: ["workspace"] }],
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const started = new Map();
    const wake = (frame) => { calls.push(frame); };
    await recoverOnce({ baseUrl: `http://127.0.0.1:${server.address().port}`, harness: "openclaw", executorId: "e1", wake, started, logger: null });
    await recoverOnce({ baseUrl: `http://127.0.0.1:${server.address().port}`, harness: "openclaw", executorId: "e1", wake, started, logger: null });
    for (let i = 0; i < 50 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].kind, "resume");
    assert.equal(calls[0].attemptId, "a1");
    assert.match(calls[0].message, /Do not call backlog_claim/);
    assert.equal(calls[0].cwd, null, "a resume without the capability stays where it was");
    assert.equal(calls[1].admissionId, "ADM-1");
    assert.equal(calls[1].cwd, "/tmp/ws/TASK-2");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("receiver rejects a bad bearer and accepts a wake", async (t) => {
  const core = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name: "workspace", enabled: true, data: { state: "active", path: "/tmp/ws/TASK-1", since: 1, exists: true } }));
  });
  await new Promise((r) => core.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => core.close(r)));
  let handler;
  const api = { registerHttpRoute: (route) => { handler = route.handler; } };
  const calls = [];
  registerReceiver({
    api,
    bearer: "secret",
    wake: (frame) => { calls.push(frame); },
    started: new Map(),
    baseUrl: `http://127.0.0.1:${core.address().port}`,
    logger: null,
  });

  const bad = { method: "POST", headers: { authorization: "Bearer nope" } };
  const badRes = { statusCode: 0, setHeader() {}, end() { this.done = true; } };
  await handler(bad, badRes);
  assert.equal(badRes.statusCode, 401);

  const pingReq = Readable.from([JSON.stringify({ type: "ping" })]);
  pingReq.method = "POST";
  pingReq.headers = { authorization: "Bearer secret" };
  const pingRes = { statusCode: 0, body: "", setHeader() {}, end(body) { this.body = body; } };
  await handler(pingReq, pingRes);
  assert.equal(pingRes.statusCode, 200);
  assert.equal(calls.length, 0);

  const req = Readable.from([JSON.stringify({ type: "wake", admissionId: "ADM-1", itemId: "TASK-1", agent: "worker", kind: "task", capabilities: ["workspace"] })]);
  req.method = "POST";
  req.headers = { authorization: "Bearer secret" };
  const res = { statusCode: 0, body: "", setHeader() {}, end(body) { this.body = body; } };
  await handler(req, res);
  assert.equal(res.statusCode, 202);
  for (let i = 0; i < 50 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].admissionId, "ADM-1");
  assert.equal(calls[0].cwd, "/tmp/ws/TASK-1", "the session starts in the workspace the wake named");

  const standbyReq = Readable.from([JSON.stringify({
    type: "wake", admissionId: "ADM-2", itemId: "TASK-2", agent: "worker", kind: "task", execution: "standby",
  })]);
  standbyReq.method = "POST";
  standbyReq.headers = { authorization: "Bearer secret" };
  const standbyRes = { statusCode: 0, body: "", setHeader() {}, end(body) { this.body = body; } };
  await handler(standbyReq, standbyRes);
  assert.equal(standbyRes.statusCode, 202);
  assert.equal(calls.length, 1, "a standby delivery does not start a session");

  const pollReq = Readable.from([JSON.stringify({ type: "wake", admissionId: "ADM-3", itemId: "TASK-3", agent: "planner", kind: "poll" })]);
  pollReq.method = "POST";
  pollReq.headers = { authorization: "Bearer secret" };
  const pollRes = { statusCode: 0, body: "", setHeader() {}, end(body) { this.body = body; } };
  await handler(pollReq, pollRes);
  assert.equal(pollRes.statusCode, 202);
  for (let i = 0; i < 50 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].kind, "poll");
  assert.equal(calls[1].agent, "planner");
  assert.equal(calls[1].itemId, "TASK-3");
  assert.match(calls[1].message, /Call backlog_poll_get with itemId "TASK-3"/);
  assert.match(calls[1].message, /follow its instructions with backlog_poll_answer/);
  assert.match(calls[1].message, /approve or deny plus confidence/);
  assert.match(calls[1].message, /mirror the human verdict/);
});

test("resume prompt carries the attempt fence", () => {
  const text = resumePrompt({ task: { id: "TASK-9" }, attemptId: "a9" });
  assert.match(text, /TASK-9/);
  assert.match(text, /a9/);
  assert.match(text, /backlog_update/);
});

test("recoverOnce prompts a poll start to read and answer the approval poll", async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/capabilities/workspace")) {
      res.end(JSON.stringify({ name: "workspace", enabled: true, data: { state: "active", path: "/tmp/ws/TASK-2", since: 1, exists: true } }));
      return;
    }
    res.end(JSON.stringify({
      resume: [],
      start: [{ admissionId: "ADM-POLL", itemId: "TASK-POLL", agent: "planner", kind: "poll", attemptNo: 1, capabilities: [] }],
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const started = new Map();
    await recoverOnce({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      harness: "openclaw",
      executorId: "e1",
      wake: (frame) => { calls.push(frame); },
      started,
      logger: null,
    });
    for (let i = 0; i < 50 && calls.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, "poll");
    assert.equal(calls[0].admissionId, "ADM-POLL");
    assert.equal(calls[0].agent, "planner");
    assert.match(calls[0].message, /Call backlog_poll_get with itemId "TASK-POLL"/);
    assert.match(calls[0].message, /backlog_poll_answer/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("resume prompt repairs a missing attempt without fencing on unknown", () => {
  const text = resumePrompt({ task: { id: "TASK-9" }, attemptId: null, needsRepair: true });
  assert.match(text, /Repair TASK-9/);
  assert.match(text, /no attemptId/);
  assert.doesNotMatch(text, /attempt \(unknown\)/);
});

test("the wake guard dedups a key in flight and settles when the child exits", async () => {
  const spawned = [];
  const settled = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const guard = createWakeGuard(
    (frame) => gate.then(() => { spawned.push(frame.admissionId); }),
    { settle: (frame) => settled.push(frame) },
  );
  const first = guard({ admissionId: "ADM-1", itemId: "T", agent: "a" });
  const dup = await guard({ admissionId: "ADM-1", itemId: "T", agent: "a" });
  assert.deepEqual(dup, { deduped: true }, "the same admission resolves deduplicated while its child lives");
  assert.equal(spawned.length, 0);
  release();
  await first;
  assert.deepEqual(spawned, ["ADM-1"]);
  assert.deepEqual(settled, [{ admissionId: "ADM-1", itemId: "T", attemptId: null }], "the exit settles the admission");
});

test("postSettle posts the settle frame to /dispatch/notify", async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.statusCode = 202;
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await postSettle({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      admissionId: "ADM-2",
      consumerId: "openclaw:host",
      bearer: "tok",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/dispatch/notify");
    assert.equal(calls[0].auth, "Bearer tok");
    assert.equal(calls[0].body.type, "settle");
    assert.equal(calls[0].body.admissionId, "ADM-2");
    assert.equal(calls[0].body.consumerId, "openclaw:host");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a workspace the layer reports missing is not used as the session cwd", async () => {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    const missing = req.url.includes("item=TASK-missing");
    res.end(JSON.stringify({
      name: "workspace",
      enabled: true,
      data: missing
        ? { state: "active", path: "/tmp/ws/TASK-missing", since: 1, exists: false }
        : { state: "active", path: "/tmp/ws/TASK-live", since: 1, exists: true },
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    assert.equal(await workspaceCwd({ baseUrl, itemId: "TASK-missing", capabilities: ["workspace"], logger: null }), null);
    assert.equal(await workspaceCwd({ baseUrl, itemId: "TASK-live", capabilities: ["workspace"], logger: null }), "/tmp/ws/TASK-live");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("the session starts in the checkout and falls back to the workspace", async () => {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url.startsWith("/capabilities/repo")) {
      const uncloned = req.url.includes("item=TASK-uncloned");
      return res.end(JSON.stringify({
        name: "repo",
        enabled: true,
        data: uncloned
          ? { state: "bound", path: "/tmp/repo/TASK-uncloned", exists: false, key: "github.com/acme/site", branch: "winch/TASK-uncloned", base: "main" }
          : { state: "ready", path: "/tmp/repo/TASK-live", exists: true, key: "github.com/acme/site", branch: "winch/TASK-live", base: "main" },
      }));
    }
    res.end(JSON.stringify({ name: "workspace", enabled: true, data: { state: "active", path: "/tmp/ws/TASK-live", exists: true } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const capabilities = ["repo", "workspace"];
    assert.equal(await sessionCwd({ baseUrl, itemId: "TASK-live", capabilities, logger: null }), "/tmp/repo/TASK-live");
    assert.equal(await sessionCwd({ baseUrl, itemId: "TASK-uncloned", capabilities, logger: null }), "/tmp/ws/TASK-live", "a bound but uncloned task keeps the workspace cwd");
    assert.equal(await sessionCwd({ baseUrl, itemId: "TASK-live", capabilities: ["workspace"], logger: null }), "/tmp/ws/TASK-live", "a wake that does not name repo never reads it");

    const live = await sessionContext({ baseUrl, itemId: "TASK-live", capabilities, logger: null });
    assert.match(live.note, /github\.com\/acme\/site on winch\/TASK-live \(base main\)/, "the wake names the tree, the branch and the base");

    const warns = [];
    const missing = await sessionContext({ baseUrl, itemId: "TASK-uncloned", capabilities, logger: { warn: (m) => warns.push(m) } });
    assert.equal(missing.cwd, "/tmp/ws/TASK-live", "a bound but uncloned task still wakes");
    assert.match(missing.note, /no worktree \(state bound\)/, "and the prompt says so");
    assert.equal(warns.length, 1, "and the log says so");
  } finally {
    await new Promise((r) => server.close(r));
  }
});
