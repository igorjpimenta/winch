import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startDispatch, sessionCwd, sessionContext, workspaceCwd } from "../../../../../../plugins/adapters/opencode/winch/dispatch.js";
import { createWakeRunner } from "../../../../../../plugins/adapters/opencode/winch/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dispatchCoreServer(onRequest) {
  return http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => onRequest(req, res, raw));
  });
}

async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
}

function dispatchOptions(baseUrl, wake) {
  return {
    baseUrl,
    harness: "opencode",
    consumerId: "opencode:test-host",
    executorId: "e1",
    bearer: "secret",
    wake,
    logger: null,
    port: 0,
    reconcileMs: 0,
  };
}

async function postWake(url, payload) {
  return fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer secret", "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function waitFor(cond, limit = 50, step = 10) {
  for (let i = 0; i < limit && !cond(); i++) await new Promise((r) => setTimeout(r, step));
}

function opencodeCoreServer(registrations) {
  return dispatchCoreServer((req, res, raw) => {
    if (req.url === "/dispatch/register") registrations.push(JSON.parse(raw));
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/capabilities/workspace")) {
      if (req.url.includes("item=TASK-404")) { res.statusCode = 404; res.end(JSON.stringify({ error: "not found" })); return; }
      res.end(JSON.stringify({ name: "workspace", enabled: true, data: { state: "active", path: "/tmp/ws/TASK-1", since: 1, exists: true } }));
      return;
    }
    res.end(JSON.stringify({ resume: [], start: [] }));
  });
}

function assertRegistration(registrations) {
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].harness, "opencode");
  assert.equal(registrations[0].consumerId, "opencode:test-host");
  assert.equal(registrations[0].executorId, "e1");
  assert.equal(registrations[0].instanceId, "e1");
  assert.match(registrations[0].url, /^http:\/\/127\.0\.0\.1:\d+\/wake$/);
}

async function expectWake(url, payload, calls) {
  const before = calls.length;
  const res = await postWake(url, payload);
  assert.equal(res.status, 202);
  await waitFor(() => calls.length > before);
  return calls[before];
}

async function wakeDeliveries(url, calls) {
  const first = await expectWake(url, { type: "wake", admissionId: "ADM-1", itemId: "TASK-1", agent: "worker", kind: "task", capabilities: ["workspace"] }, calls);
  assert.equal(calls.length, 1);
  const missing = await expectWake(url, { type: "wake", admissionId: "ADM-3", itemId: "TASK-404", agent: "worker", kind: "task", capabilities: ["workspace"] }, calls);
  const other = await expectWake(url, { type: "wake", admissionId: "ADM-4", itemId: "TASK-5", agent: "worker", kind: "task", capabilities: ["other"] }, calls);
  const standby = await postWake(url, { type: "wake", admissionId: "ADM-2", itemId: "TASK-2", agent: "worker", kind: "task", execution: "standby" });
  assert.equal(standby.status, 202);
  await new Promise((r) => setImmediate(r));
  return { first, missing, other };
}

function fakeOpencodeBinary(dir, out) {
  const bin = path.join(dir, "fake-opencode.mjs");
  writeFileSync(bin, `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.OUT, process.cwd());\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function workspaceCoreServerFor(ws) {
  return http.createServer((req, res) => {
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
}

function setProcessEnv(t, vars) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) saved[k] = process.env[k];
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function repoFallbackServer() {
  return http.createServer((req, res) => {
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
}

test("two dispatch instances in one process resume an attempt once", async () => {
  const resumeRow = { task: { id: "TASK-9", assignee_agent: "worker" }, attemptId: "ATT-9", leaseEpoch: 1 };
  const calls = [];
  const core = dispatchCoreServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/dispatch/recover" ? { resume: [resumeRow], start: [] } : {}));
  });
  const baseUrl = await listen(core);
  const make = () => startDispatch(dispatchOptions(baseUrl, (frame) => { calls.push(frame); }));
  const first = make();
  const second = make();
  try {
    await Promise.all([first.ready, second.ready]);
    await waitFor(() => calls.length > 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.length, 1, "one resume child per attempt per process");
    assert.equal(calls[0].attemptId, "ATT-9");
  } finally {
    await first.close();
    await second.close();
    await new Promise((r) => core.close(r));
  }
});

test("listener registers with core and accepts a wake", async (t) => {
  const registrations = [];
  const calls = [];
  const core = opencodeCoreServer(registrations);
  const baseUrl = await listen(core);
  const dir = mkdtempSync(path.join(tmpdir(), "winch-opencode-dispatch-"));
  const dispatch = startDispatch(dispatchOptions(baseUrl, (frame) => { calls.push(frame); }));
  t.after(() => dispatch.close());
  t.after(() => new Promise((r) => core.close(r)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await dispatch.ready;
  await waitFor(() => registrations.length > 0);
  assertRegistration(registrations);

  const ping = await postWake(registrations[0].url, { type: "ping" });
  assert.equal(ping.status, 200);
  assert.equal(calls.length, 0);

  const { first, missing, other } = await wakeDeliveries(registrations[0].url, calls);
  assert.equal(first.admissionId, "ADM-1");
  assert.equal(first.cwd, "/tmp/ws/TASK-1", "the session starts in the workspace the wake named");
  assert.equal(missing.cwd, null, "an unreadable layer leaves the session where it was");
  assert.equal(other.cwd, null, "a wake without the capability is never read");
  assert.equal(calls.length, 3, "a standby delivery does not start a session");
});

test("a delivered wake starts the child in the workspace the layer names", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-dispatch-ws-"));
  const ws = path.join(dir, "ws", "TASK-7");
  mkdirSync(ws, { recursive: true });
  const out = path.join(dir, "cwd.txt");
  const bin = fakeOpencodeBinary(dir, out);

  const core = workspaceCoreServerFor(ws);
  const baseUrl = await listen(core);

  t.after(() => new Promise((r) => core.close(r)));
  setProcessEnv(t, { OPENCODE_BIN: bin, OUT: out, WINCH_DISPATCH_ENABLED: "0" });
  // The detached child holds its cwd until it exits; the assert fires as
  // soon as cwd.txt lands, so give the rm a grace window.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  const runner = createWakeRunner({ logger: null, stateDir: path.join(dir, "state"), dispatchUrl: baseUrl, bearer: "secret" });
  const dispatch = startDispatch(dispatchOptions(baseUrl, (frame) => runner.wake(frame)));
  t.after(() => dispatch.close());
  const ready = await dispatch.ready;

  const res = await postWake(`http://127.0.0.1:${ready.port}/wake`, { type: "wake", admissionId: "ADM-7", itemId: "TASK-7", agent: "worker", kind: "task", capabilities: ["workspace"] });
  assert.equal(res.status, 202);

  await waitFor(() => existsSync(out), 100, 20);
  assert.equal(realpathSync(readFileSync(out, "utf8")), realpathSync(ws));
  // The child holds its cwd; spawnWake unlinks the wake record on exit.
  const stateDir = path.join(dir, "state");
  await waitFor(() => !readdirSync(stateDir).some((f) => f.startsWith("wake-")), 250, 20);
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
  const server = repoFallbackServer();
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
