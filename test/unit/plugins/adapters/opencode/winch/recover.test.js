// Mirror of plugins/adapters/opencode/winch/recover.js: the reconcile pass
// re-wakes assigned rows once, dedupes by attempt key, and never throws.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { recoverOnce, reconcile } from "../../../../../../plugins/adapters/opencode/winch/recover.js";

function coreServer(resumeRows, startRows) {
  return http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/dispatch/recover" ? { resume: resumeRows, start: startRows } : {}));
    });
  });
}

test("recoverOnce wakes resume and start rows and dedupes a second pass", async () => {
  const server = coreServer(
    [{ task: { id: "TASK-1", assignee_agent: "worker" }, attemptId: "a1" }],
    [{ admissionId: "ADM-1", itemId: "TASK-2", agent: "worker", kind: "task", attemptNo: 1 }],
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const calls = [];
    const started = new Map();
    const opts = { baseUrl: `http://127.0.0.1:${server.address().port}`, harness: "opencode", consumerId: "c", executorId: "e1", wake: (f) => calls.push(f), started, logger: null };
    await recoverOnce(opts);
    await recoverOnce(opts);
    for (let i = 0; i < 50 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 2, "one wake per row, never a repeat");
    assert.equal(calls[0].kind, "resume");
    assert.equal(calls[0].attemptId, "a1");
    assert.equal(calls[0].sessionKey, "TASK-1");
    assert.equal(calls[1].admissionId, "ADM-1");
    assert.equal(calls[1].leaseEpoch, 0, "a row without a lease epoch wakes with 0");
    assert.equal(calls[1].sessionKey, undefined, "a start wake carries no session key");
    assert.ok(started.has("resume:TASK-1:a1"));
    assert.ok(started.has("start:ADM-1:1"));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("rows without an identity are skipped and a failed wake releases its key", async () => {
  const server = coreServer(
    [{ task: null }, { task: { id: "TASK-3", assignee_agent: "w" }, attemptId: "a3" }],
    [{ itemId: null }, { admissionId: "ADM-2", itemId: "TASK-4", agent: "w" }],
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const calls = [];
    const started = new Map();
    await recoverOnce({ baseUrl: `http://127.0.0.1:${server.address().port}`, harness: "opencode", executorId: "e1", wake: (f) => calls.push(f), started, logger: null });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 2, "identity-less rows never wake");
    const retryStarted = new Map();
    await recoverOnce({ baseUrl: `http://127.0.0.1:${server.address().port}`, harness: "opencode", executorId: "e1", wake: () => { throw new Error("down"); }, started: retryStarted, logger: null });
    for (let i = 0; i < 50 && (retryStarted.has("resume:TASK-3:a3") || retryStarted.has("start:ADM-2:none")); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(retryStarted.has("resume:TASK-3:a3"), false, "failed resume releases its key");
    assert.equal(retryStarted.has("start:ADM-2:none"), false, "failed start releases its key");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("reconcile logs a recover failure instead of throwing", async () => {
  const warns = [];
  await reconcile({
    baseUrl: "http://127.0.0.1:1",
    harness: "opencode",
    consumerId: "c",
    executorId: "e1",
    wake: () => assert.fail("no wake without recover"),
    started: new Map(),
    logger: { warn: (m) => warns.push(m) },
  });
  assert.equal(warns.length, 1);
  assert.match(warns[0], /dispatch recover failed/);
});
