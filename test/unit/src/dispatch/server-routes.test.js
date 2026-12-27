import test from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../../../../src/dispatch/server-routes.js";
import { parseSessionKey, normalizeUsage } from "../../../../src/dispatch/server-support.js";

function makeCtx() {
  const responses = [];
  const calls = { settled: [], upserts: [], usage: [], toolUse: [] };
  const res = {
    writeHead: () => {},
    end: (body) => responses.push(JSON.parse(body ?? "{}")),
  };
  const ctx = {
    authToken: null,
    consumerTtlMs: 90000,
    pump: 0,
    state: { closing: false, pumping: false },
    store: {
      webhook: { upsert: (row) => { calls.upserts.push(row); return { ...row, topic: "dispatch", generation: 3, leaseUntil: 5, instanceId: row.instanceId }; } },
      delivery: { settle: (arg) => calls.settled.push(["delivery", arg]) },
      resume: { settle: (arg) => calls.settled.push(["resume", arg]) },
      capability: { list: () => [{ name: "net", enabled: true, known: true }] },
    },
    calls,
  };
  ctx.res = res;
  return { ctx, responses, calls, res };
}

function req(method, url, body) {
  const chunks = body ? [Buffer.from(JSON.stringify(body))] : [];
  return {
    method,
    url,
    headers: {},
    [Symbol.asyncIterator]() {
      let i = 0;
      return { next: () => (i < chunks.length ? { value: chunks[i++], done: false } : { value: undefined, done: true }) };
    },
  };
}

test("POST /usage without a body field is rejected with 400", async () => {
  const { ctx, responses } = makeCtx();
  await handleRequest(ctx, req("POST", "/usage", {}), ctx.res);
  assert.equal(responses[0].error, "usage requires sessionKey");
});

test("normalizeUsage aliases and rejects empty payloads", () => {
  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage({}), null);
  assert.deepEqual(normalizeUsage({ tokens_in: 5, cost_usd: 0.2 }), { model: null, tokensIn: 5, tokensOut: null, cacheRead: null, costUsd: 0.2, toolCalls: null });
});

test("parseSessionKey splits harness:agent:session", () => {
  assert.deepEqual(parseSessionKey("codex:atlas:s-1"), { harness: "codex", agent: "atlas", session: "s-1" });
  assert.equal(parseSessionKey("nocolon"), null);
});

test("GET /capabilities lists known rows", async () => {
  const { ctx, responses } = makeCtx();
  await handleRequest(ctx, req("GET", "/capabilities"), ctx.res);
  assert.deepEqual(responses[0], [{ name: "net", enabled: true }]);
});

test("unknown route is a 404", async () => {
  const { ctx, responses } = makeCtx();
  await handleRequest(ctx, req("GET", "/nope"), ctx.res);
  assert.deepEqual(responses[0], { error: "not found" });
});
