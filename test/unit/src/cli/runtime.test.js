import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  makeLogger,
  fail,
  loadConfig,
  manualExecutorId,
  runLongLivedServer,
} from "../../../../src/cli/runtime.js";

function stubExit(t) {
  const originalExit = process.exit;
  const originalError = console.error;
  const exits = [];
  const errors = [];
  process.exit = (code) => {
    exits.push(code);
    throw new Error(`exit:${code}`);
  };
  console.error = (...args) => errors.push(args.join(" "));
  t.after(() => {
    process.exit = originalExit;
    console.error = originalError;
  });
  return { exits, errors };
}

test("manualExecutorId is a stable 12-hex id derived from the url", () => {
  const first = manualExecutorId("http://gw/wake");
  assert.match(first, /^manual-[0-9a-f]{12}$/);
  assert.equal(manualExecutorId("http://gw/wake"), first);
  assert.notEqual(manualExecutorId("http://other/wake"), first);
});

test("loadConfig parses inline JSON, reads a file, and treats absence as undefined", (t) => {
  assert.equal(loadConfig({}), undefined);
  assert.deepEqual(loadConfig({ config: "{\"a\":1}" }), { a: 1 });
  const dir = mkdtempSync(path.join(tmpdir(), "winch-runtime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  writeFileSync(file, "{\"b\":2}");
  assert.deepEqual(loadConfig({ config: file }), { b: 2 });
});

test("loadConfig fails the command when config is neither JSON nor a readable file", (t) => {
  const { exits, errors } = stubExit(t);
  assert.throws(() => loadConfig({ config: "not-json-and-no-file" }), /exit:2/);
  assert.deepEqual(exits, [2]);
  assert.match(errors[0], /--config is neither JSON nor a readable file/);
});

test("fail logs and exits with the given code", (t) => {
  const { exits, errors } = stubExit(t);
  assert.throws(() => fail("boom", 1), /exit:1/);
  assert.deepEqual(exits, [1]);
  assert.deepEqual(errors, ["boom"]);
});

test("makeLogger sends every level to stderr", (t) => {
  const originalError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(" "));
  t.after(() => { console.error = originalError; });
  const logger = makeLogger();
  logger.info("i");
  logger.warn("w");
  logger.error("e");
  assert.deepEqual(errors, ["i", "w", "e"]);
});

test("runLongLivedServer closes transport and store when starting plugin tasks fails", (t) => {
  const originalError = console.error;
  console.error = () => {};
  t.after(() => { console.error = originalError; });
  let closedServer = false;
  let closedStore = false;
  const store = { close() { closedStore = true; } };
  const plan = { serverTasks: new Map([["boom", () => { throw new Error("task failed"); }]]) };
  assert.throws(
    () => runLongLivedServer({
      store,
      plan,
      logger: null,
      closeServer: () => { closedServer = true; },
    }),
    /task failed/,
  );
  assert.equal(closedServer, true);
  assert.equal(closedStore, true);
});

test("runLongLivedServer stops tasks, closes transport and store on shutdown", async (t) => {
  const originalExit = process.exit;
  const exits = [];
  process.exit = (code) => { exits.push(code); };
  t.after(() => { process.exit = originalExit; });
  const calls = [];
  let aborted = false;
  const store = { close() { calls.push("store"); } };
  const plan = {
    serverTasks: new Map([["p", ({ signal }) => {
      signal.addEventListener("abort", () => { aborted = true; });
      return { stop: async () => { calls.push("task"); } };
    }]]),
  };
  runLongLivedServer({
    store,
    plan,
    logger: { warn() {} },
    closeServer: () => { calls.push("server"); },
  });
  process.emit("SIGINT");
  process.emit("SIGTERM");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(aborted, true);
  assert.deepEqual(calls, ["task", "server", "store"]);
  assert.ok(exits.length >= 1);
  assert.ok(exits.every((code) => code === 0));
});
