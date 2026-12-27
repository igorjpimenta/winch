import test from "node:test";
import assert from "node:assert/strict";
import { json, unauthorized, readJson, prepareRecoverRows } from "../../../../src/dispatch/server-support.js";

function makeRes() {
  const record = { status: null, bodies: [] };
  return {
    record,
    writeHead: (status) => { record.status = status; },
    end: (body) => record.bodies.push(body),
  };
}

function req(chunks) {
  return {
    headers: {},
    [Symbol.asyncIterator]() {
      let i = 0;
      return { next: () => (i < chunks.length ? { value: chunks[i++], done: false } : { value: undefined, done: true }) };
    },
  };
}

test("json writes the status and a JSON body", () => {
  const res = makeRes();
  json(res, 201, { ok: true });
  assert.equal(res.record.status, 201);
  assert.deepEqual(JSON.parse(res.record.bodies[0]), { ok: true });
});

test("unauthorized only enforces when a token is set", () => {
  const ctx = { authToken: "t" };
  assert.equal(unauthorized(ctx, { headers: { authorization: "Bearer t" } }), false);
  assert.equal(unauthorized(ctx, { headers: { authorization: "Bearer nope" } }), true);
  assert.equal(unauthorized({ authToken: null }, { headers: {} }), false);
});

test("readJson parses a body, rejects oversize with 413 and defaults empty to {}", async () => {
  const ctx = {};
  const res = makeRes();
  assert.deepEqual(await readJson(ctx, req([Buffer.from('{"a":1}')]), res), { a: 1 });
  assert.equal(await readJson(ctx, req([Buffer.from("x".repeat(1024 * 1024 + 1))]), res), undefined);
  assert.equal(res.record.status, 413);
  assert.deepEqual(await readJson(ctx, req([]), res), {});
});

const stubStore = () => ({
  calls: { reset: [], settled: [] },
  delivery: { resetForConsumer: (...a) => stub.calls.reset.push(a) },
  resume: { settle: (arg) => stub.calls.settled.push(arg) },
  item: { get: () => ({ capabilities: ["cap"] }) },
});
const stub = { calls: { reset: [], settled: [] } };

test("prepareRecoverRows skips resume rows without a task id", () => {
  const store = stubStore();
  const out = prepareRecoverRows(store, {
    start: [],
    resume: [{ task: null }],
  }, { consumerId: "c1", at: 0, logger: console });
  assert.deepEqual(out.start, []);
  assert.deepEqual(out.resume, []);
  assert.deepEqual(store.calls.settled, []);
});
