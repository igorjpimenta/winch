import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import {
  createWakeHandler,
  postSettle,
  recoverOnce,
  repoContext,
  sessionContext,
  workspaceCwd,
} from "../../../../../../../plugins/adapters/claude/winch/lib/dispatch.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function capabilityFetch(calls) {
  return async (url, init) => {
    calls.push({ url, auth: init?.headers?.authorization });
    if (url.includes("/capabilities/repo")) {
      const uncloned = url.includes("item=TASK-uncloned");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: "repo",
          enabled: true,
          data: uncloned
            ? { state: "bound", path: "/tmp/repo/TASK-uncloned", exists: false, key: "github.com/acme/site", branch: "winch/TASK-uncloned", base: "main" }
            : { state: "ready", path: "/tmp/repo/TASK-live", exists: true, key: "github.com/acme/site", branch: "winch/TASK-live", base: "main" },
        }),
      };
    }
    if (url.includes("/capabilities/workspace")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ name: "workspace", enabled: true, data: { state: "active", path: "/tmp/ws/TASK-live", exists: true } }),
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

test("capability reads carry the dispatch token and respect declared capabilities", async () => {
  const calls = [];
  const fetchImpl = capabilityFetch(calls);
  const opts = { baseUrl: "http://dispatch.test/", token: "mgmt", itemId: "TASK-live", capabilities: ["repo", "workspace"], logger: null, fetchImpl };
  assert.equal(await workspaceCwd(opts), "/tmp/ws/TASK-live");
  assert.equal(calls[0].url, "http://dispatch.test/capabilities/workspace?item=TASK-live");
  assert.equal(calls[0].auth, "Bearer mgmt");
  assert.equal(await repoContext({ ...opts, itemId: "TASK-uncloned" }).then((r) => r.exists), false);
  assert.equal(calls[1].url, "http://dispatch.test/capabilities/repo?item=TASK-uncloned");
  assert.equal(calls[1].auth, "Bearer mgmt");
  assert.equal(await workspaceCwd({ ...opts, capabilities: [] }), null, "a wake that does not declare workspace never reads it");
  assert.equal(await repoContext({ ...opts, capabilities: ["workspace"] }), null);
});

test("sessionContext prefers an existing checkout and explains a missing worktree", async () => {
  const calls = [];
  const fetchImpl = capabilityFetch(calls);
  const opts = { baseUrl: "http://dispatch.test", token: "mgmt", itemId: "TASK-live", capabilities: ["repo", "workspace"], logger: null, fetchImpl };
  const live = await sessionContext(opts);
  assert.equal(live.cwd, "/tmp/repo/TASK-live");
  assert.match(live.note, /github\.com\/acme\/site on winch\/TASK-live \(base main\) at \/tmp\/repo\/TASK-live/);

  const warnings = [];
  const missing = await sessionContext({
    ...opts,
    itemId: "TASK-uncloned",
    logger: { warn: (line) => warnings.push(line) },
  });
  assert.equal(missing.cwd, "/tmp/ws/TASK-live");
  assert.match(missing.note, /no worktree \(state bound\)/);
  assert.match(warnings[0], /TASK-uncloned is bound to github\.com\/acme\/site/);
});

test("createWakeHandler passes capabilities, cwd and the worktree note through", async () => {
  const calls = [];
  const fetchImpl = capabilityFetch(calls);
  const wakes = [];
  const handler = createWakeHandler({
    bearer: "secret",
    wake: (frame) => { wakes.push(frame); },
    baseUrl: "http://dispatch.test",
    token: "mgmt",
    logger: null,
    fetchImpl,
  });
  const req = Readable.from([JSON.stringify({
    type: "wake", admissionId: "ADM-1", itemId: "TASK-live", agent: "atlas", kind: "task",
    attemptNo: 2, leaseEpoch: 1, capabilities: ["repo", "workspace"],
  })]);
  req.method = "POST";
  req.headers = { authorization: "Bearer secret" };
  const res = { statusCode: 0, body: "", setHeader() {}, end(body) { this.body = body; } };
  await handler(req, res);
  assert.equal(res.statusCode, 202);
  for (let i = 0; i < 100 && wakes.length === 0; i++) await sleep(10);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].message, /Claim task TASK-live/);
  assert.match(wakes[0].message, /Worktree: github\.com\/acme\/site/);
  assert.equal(wakes[0].cwd, "/tmp/repo/TASK-live");
  assert.equal(wakes[0].attemptNo, 2);
  assert.deepEqual(wakes[0].capabilities, ["repo", "workspace"]);
});

test("recoverOnce resolves capability context for resume and start rows and settles with attemptNo", async () => {
  const wakes = [];
  const fetches = [];
  const fetchImpl = async (url, init) => {
    fetches.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    if (url.endsWith("/dispatch/recover")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          resume: [{
            task: { id: "TASK-R", assignee_agent: "atlas" },
            attemptId: "att-r",
            attemptNo: 3,
            sessionId: "WS-R",
            externalSessionId: "sess-old",
            sessionKey: "claude:atlas:sess-old",
            leaseEpoch: 2,
            capabilities: ["workspace"],
          }],
          start: [{
            admissionId: "ADM-S",
            itemId: "TASK-S",
            agent: "atlas",
            kind: "task",
            attemptNo: 1,
            leaseEpoch: 0,
            capabilities: ["workspace"],
          }],
        }),
      };
    }
    if (url.includes("/capabilities/workspace")) {
      const item = new URL(url).searchParams.get("item");
      return { ok: true, status: 200, json: async () => ({ data: { path: `/tmp/ws/${item}`, exists: true } }) };
    }
    if (url.includes("/capabilities/repo")) {
      return { ok: true, status: 404, json: async () => ({}) };
    }
    if (url.endsWith("/dispatch/notify")) return { ok: true, status: 202 };
    throw new Error(`unexpected fetch ${url}`);
  };
  const started = new Map();
  await recoverOnce({
    baseUrl: "http://dispatch.test",
    harness: "claude",
    consumerId: "claude:host",
    executorId: "exec-1",
    token: "mgmt",
    wake: (frame) => { wakes.push(frame); },
    started,
    logger: null,
    fetchImpl,
  });
  for (let i = 0; i < 100 && wakes.length < 2; i++) await sleep(10);
  assert.equal(wakes.length, 2);
  const resume = wakes.find((w) => w.kind === "resume");
  const start = wakes.find((w) => w.kind === "task");
  assert.equal(resume.cwd, "/tmp/ws/TASK-R");
  assert.equal(resume.attemptNo, 3);
  assert.deepEqual(resume.capabilities, ["workspace"]);
  assert.equal(start.cwd, "/tmp/ws/TASK-S");
  assert.equal(start.attemptNo, 1);
  assert.equal(fetches.filter((f) => f.url.includes("/capabilities/repo")).length, 0, "repo is not read unless the row declares it");
  assert.equal(fetches.find((f) => f.url.includes("/capabilities/workspace")).init.headers.authorization, "Bearer mgmt");
});

test("postSettle posts attemptNo and logs non-2xx responses", async () => {
  const calls = [];
  const warnings = [];
  await postSettle({
    baseUrl: "http://dispatch.test/",
    itemId: "TASK-1",
    attemptId: "att-1",
    attemptNo: 4,
    consumerId: "claude:host",
    token: "mgmt",
    logger: { warn: (line) => warnings.push(line) },
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return { ok: false, status: 403 };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://dispatch.test/dispatch/notify");
  assert.equal(calls[0].init.headers.authorization, "Bearer mgmt");
  assert.equal(calls[0].body.type, "settle");
  assert.equal(calls[0].body.attemptNo, 4);
  assert.match(warnings[0], /settle TASK-1 returned 403/);
});
