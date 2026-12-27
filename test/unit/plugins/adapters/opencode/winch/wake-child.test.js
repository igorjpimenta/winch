// Mirror of plugins/adapters/opencode/winch/wake-child.js: wake-record
// bookkeeping and the settle window keyed by the child's exit.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childResult, settleIn, wakeIn, writeWakeRecord } from "../../../../../../plugins/adapters/opencode/winch/wake-child.js";

test("writeWakeRecord persists a resolvable child record and skips pid-less spawns", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-child-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  const child = { pid: 4242 };
  writeWakeRecord({ file: path.join(stateDir, "wake-1-4242.json"), stateDir, child, agent: "a", message: "m", logger: null });
  const recorded = JSON.parse(readFileSync(path.join(stateDir, "wake-1-4242.json"), "utf8"));
  assert.equal(recorded.pid, 4242);
  assert.equal(recorded.ownerPid, process.pid);
  assert.equal(recorded.agent, "a");

  writeWakeRecord({ file: null, stateDir, child: { pid: null }, agent: "a", message: "m", logger: null });
  assert.equal(readdirSync(stateDir).length, 1, "no record without a child pid");

  const warns = [];
  writeWakeRecord({ file: path.join(dir, "nope", "wake.json"), stateDir: dir, child, agent: "a", message: "m", logger: { warn: (m) => warns.push(m) } });
  assert.equal(warns.length, 1, "an unwritable record warns instead of throwing");
});

test("childResult resolves on exit 0, rejects with stderr tail otherwise", async (t) => {
  const outcome = (code, stderrLine) => new Promise((resolve, reject) => {
    const handlers = {};
    const child = {
      stderr: { on: (name, fn) => { handlers.stderr = fn; } },
      on: (name, fn) => { handlers[name] = fn; },
    };
    childResult(child, null, () => {}, resolve, reject);
    handlers.stderr?.(Buffer.from(stderrLine));
    handlers.exit?.(code);
  });
  await assert.doesNotReject(outcome(0, "noise"));
  await assert.rejects(outcome(7, "boom"), /exit 7: boom/);
  await assert.rejects(outcome(3, ""), /exit 3$/);
});

test("wakeIn dedupes by key and settles on exit; settleIn posts only with a url and a target", async (t) => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true }; };
  t.after(() => { globalThis.fetch = originalFetch; });

  const inflight = new Set();
  const settles = [];
  const wake = wakeIn({
    spawnWake: async ({ agent }) => `${agent}-ran`,
    inflight,
    settle: (frame) => settles.push(frame),
  });
  const first = wake({ agent: "a", message: "m", key: "k", admissionId: "ADM-1", itemId: "T" });
  const dup = await wake({ agent: "a", message: "m", key: "k" });
  assert.deepEqual(dup, { deduped: true });
  assert.equal(await first, "a-ran");
  assert.deepEqual(settles, [{ admissionId: "ADM-1", itemId: "T", attemptId: null }]);
  assert.equal(inflight.has("k"), false, "the key frees when the child exits");

  await exerciseSettleIn(calls);
});

async function exerciseSettleIn(calls) {
  const settle = settleIn({ dispatchUrl: "http://127.0.0.1:38293/", bearer: "tok", consumerId: "c", logger: null });
  settle({ admissionId: "ADM-2", itemId: null });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:38293/dispatch/notify");
  assert.equal(calls[0].opts.headers.authorization, "Bearer tok");
  assert.equal(JSON.parse(calls[0].opts.body).consumerId, "c");

  settle({});
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1, "no settle frame without an admission or item");

  const dead = settleIn({ dispatchUrl: null, bearer: null, consumerId: null, logger: null });
  dead({ admissionId: "ADM-3" });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1, "no settle without a dispatch url");
}
