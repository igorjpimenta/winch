import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startDispatch, sessionCwd, sessionContext, workspaceCwd } from "../../../../../../plugins/adapters/opencode/winch/dispatch.js";
import { createWakeRunner } from "../../../../../../plugins/adapters/opencode/winch/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("two dispatch instances in one process resume an attempt once", async () => {
  const resumeRow = {
    task: { id: "TASK-9", assignee_agent: "worker" },
    attemptId: "ATT-9",
    leaseEpoch: 1,
  };
  const core = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/dispatch/recover" ? { resume: [resumeRow], start: [] } : {}));
    });
  });
  await new Promise((r) => core.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${core.address().port}`;
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const make = () => startDispatch({
    baseUrl,
    harness: "opencode",
    consumerId: "opencode:test-host",
    executorId: "e1",
    bearer: "secret",
    wake: (frame) => { calls.push(frame); return gate; },
    logger: null,
    port: 0,
    reconcileMs: 0,
  });
  const first = make();
  const second = make();
  try {
    await Promise.all([first.ready, second.ready]);
    for (let i = 0; i < 50 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.length, 1, "one resume child per attempt per process while in flight");
    assert.equal(calls[0].attemptId, "ATT-9");
  } finally {
    release();
    await first.close();
    await second.close();
    await new Promise((r) => core.close(r));
  }
});

test("listener registers with core and accepts a wake", async () => {
  const registrations = [];
  const core = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      if (req.url === "/dispatch/register") registrations.push(JSON.parse(raw));
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/capabilities/workspace")) {
        if (req.url.includes("item=TASK-404")) { res.statusCode = 404; res.end(JSON.stringify({ error: "not found" })); return; }
        res.end(JSON.stringify({ name: "workspace", enabled: true, data: { state: "active", path: "/tmp/ws/TASK-1", since: 1, exists: true } }));
        return;
      }
      res.end(JSON.stringify({ resume: [], start: [] }));
    });
  });
  await new Promise((r) => core.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(path.join(tmpdir(), "winch-opencode-dispatch-"));
  const calls = [];
  const dispatch = startDispatch({
    baseUrl: `http://127.0.0.1:${core.address().port}`,
    harness: "opencode",
    consumerId: "opencode:test-host",
    executorId: "e1",
    bearer: "secret",
    wake: (frame) => { calls.push(frame); },
    logger: null,
    port: 0,
    reconcileMs: 0,
  });
  try {
    await dispatch.ready;
    for (let i = 0; i < 50 && registrations.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].harness, "opencode");
    assert.equal(registrations[0].consumerId, "opencode:test-host");
    assert.equal(registrations[0].executorId, "e1");
    assert.equal(registrations[0].instanceId, "e1");
    assert.match(registrations[0].url, /^http:\/\/127\.0\.0\.1:\d+\/wake$/);
    const ping = await fetch(registrations[0].url, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ type: "ping" }),
    });
    assert.equal(ping.status, 200);
    assert.equal(calls.length, 0);

    const res = await fetch(registrations[0].url, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ type: "wake", admissionId: "ADM-1", itemId: "TASK-1", agent: "worker", kind: "task", capabilities: ["workspace"] }),
    });
    assert.equal(res.status, 202);
    for (let i = 0; i < 50 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].admissionId, "ADM-1");
    assert.equal(calls[0].cwd, "/tmp/ws/TASK-1", "the session starts in the workspace the wake named");

    const missing = await fetch(registrations[0].url, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ type: "wake", admissionId: "ADM-3", itemId: "TASK-404", agent: "worker", kind: "task", capabilities: ["workspace"] }),
    });
    assert.equal(missing.status, 202);
    for (let i = 0; i < 50 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls[1].cwd, null, "an unreadable layer leaves the session where it was");

    const other = await fetch(registrations[0].url, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ type: "wake", admissionId: "ADM-4", itemId: "TASK-5", agent: "worker", kind: "task", capabilities: ["other"] }),
    });
    assert.equal(other.status, 202);
    for (let i = 0; i < 50 && calls.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls[2].cwd, null, "a wake without the capability is never read");

    const standby = await fetch(registrations[0].url, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ type: "wake", admissionId: "ADM-2", itemId: "TASK-2", agent: "worker", kind: "task", execution: "standby" }),
    });
    assert.equal(standby.status, 202);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 3, "a standby delivery does not start a session");
  } finally {
    await dispatch.close();
    await new Promise((r) => core.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a delivered wake starts the child in the workspace the layer names", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-dispatch-ws-"));
  const ws = path.join(dir, "ws", "TASK-7");
  mkdirSync(ws, { recursive: true });
  const out = path.join(dir, "cwd.txt");
  const bin = path.join(dir, "fake-opencode.mjs");
  writeFileSync(bin, `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.OUT, process.cwd());\n`);
  chmodSync(bin, 0o755);

  const core = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/capabilities/workspace")) {
        res.end(JSON.stringify({ name: "workspace", enabled: true, data: { state: "active", path: ws, since: 1, exists: true } }));
        return;
      }
      res.end(JSON.stringify({ resume: [], start: [] }));
    });
  });
  await new Promise((r) => core.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${core.address().port}`;

  const saved = { OPENCODE_BIN: process.env.OPENCODE_BIN, OUT: process.env.OUT, WINCH_DISPATCH_ENABLED: process.env.WINCH_DISPATCH_ENABLED };
  process.env.OPENCODE_BIN = bin;
  process.env.OUT = out;
  process.env.WINCH_DISPATCH_ENABLED = "0";
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return new Promise((r) => core.close(r));
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runner = createWakeRunner({ logger: null, stateDir: path.join(dir, "state"), dispatchUrl: baseUrl, bearer: "secret" });
  const dispatch = startDispatch({
    baseUrl,
    harness: "opencode",
    consumerId: "opencode:test-host",
    executorId: "e1",
    bearer: "secret",
    wake: (frame) => runner.wake(frame),
    logger: null,
    port: 0,
    reconcileMs: 0,
  });
  t.after(() => dispatch.close());
  const ready = await dispatch.ready;

  const res = await fetch(`http://127.0.0.1:${ready.port}/wake`, {
    method: "POST",
    headers: { authorization: "Bearer secret", "content-type": "application/json" },
    body: JSON.stringify({ type: "wake", admissionId: "ADM-7", itemId: "TASK-7", agent: "worker", kind: "task", capabilities: ["workspace"] }),
  });
  assert.equal(res.status, 202);

  for (let i = 0; i < 100 && !existsSync(out); i++) await sleep(20);
  assert.equal(realpathSync(readFileSync(out, "utf8")), realpathSync(ws));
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

test("a delivered wake carries the claim prompt and the worktree note", async () => {
  const core = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/capabilities/repo")) {
      res.end(JSON.stringify({
        name: "repo", enabled: true,
        data: { state: "ready", path: "/tmp/repo/TASK-R", exists: true, key: "github.com/acme/site", branch: "winch/TASK-R", base: "main" },
      }));
      return;
    }
    if (req.url?.startsWith("/capabilities/workspace")) {
      res.end(JSON.stringify({ name: "workspace", enabled: true, data: { state: "active", path: "/tmp/ws/TASK-R", exists: true } }));
      return;
    }
    res.end(JSON.stringify({ resume: [], start: [] }));
  });
  await new Promise((r) => core.listen(0, "127.0.0.1", r));
  const calls = [];
  const dispatch = startDispatch({
    baseUrl: `http://127.0.0.1:${core.address().port}`,
    harness: "opencode",
    consumerId: "opencode:test-host",
    executorId: "e1",
    bearer: "secret",
    wake: (frame) => { calls.push(frame); },
    logger: null,
    port: 0,
    reconcileMs: 0,
  });
  try {
    const ready = await dispatch.ready;
    const res = await fetch(`http://127.0.0.1:${ready.port}/wake`, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({
        type: "wake", admissionId: "ADM-R", itemId: "TASK-R", agent: "worker",
        kind: "task", attemptNo: 1, capabilities: ["repo", "workspace"],
      }),
    });
    assert.equal(res.status, 202);
    for (let i = 0; i < 100 && calls.length === 0; i++) await sleep(10);
    assert.equal(calls.length, 1);
    assert.match(calls[0].message, /Claim task TASK-R with backlog_claim/);
    assert.match(calls[0].message, /Worktree: github\.com\/acme\/site on winch\/TASK-R \(base main\) at \/tmp\/repo\/TASK-R/);
    assert.equal(calls[0].cwd, "/tmp/repo/TASK-R");
    assert.deepEqual(calls[0].capabilities, ["repo", "workspace"]);
    assert.equal(calls[0].key, "start:ADM-R:1");
  } finally {
    await dispatch.close();
    await new Promise((r) => core.close(r));
  }
});
