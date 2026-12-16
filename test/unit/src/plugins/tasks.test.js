// tasks.test.js — long-lived plugin server task start/stop ordering.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServerTasks } from "../../../../src/plugins/tasks.js";

test("server tasks receive store/logger/signal and stop in reverse order", async () => {
  const calls = [];
  const plan = {
    serverTasks: new Map([
      ["a", ({ store, signal }) => {
        calls.push(["start-a", store, signal]);
        return { stop: async () => { calls.push(["stop-a", signal.aborted]); } };
      }],
      ["b", () => {
        calls.push(["start-b"]);
        return { stop: async () => { calls.push(["stop-b"]); } };
      }],
    ]),
  };
  const store = { id: "s" };
  const logger = { warn() {} };
  const tasks = startServerTasks({ plan, store, logger });
  assert.deepEqual(tasks.names, ["a", "b"]);
  await tasks.stop();
  await tasks.stop();
  assert.deepEqual(calls.map((c) => c[0]), ["start-a", "start-b", "stop-b", "stop-a"]);
  assert.equal(calls[0][1], store);
  assert.equal(calls.find((c) => c[0] === "stop-a")[1], true);
});

test("a start failure stops already started tasks and surfaces the error", () => {
  const stopped = [];
  const plan = {
    serverTasks: new Map([
      ["a", () => ({ stop: async () => { stopped.push("a"); } })],
      ["b", () => { throw new Error("boom"); }],
    ]),
  };
  assert.throws(() => startServerTasks({ plan, store: {}, logger: null }), /boom/);
  assert.deepEqual(stopped, ["a"]);
});
