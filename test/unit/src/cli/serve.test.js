import { test } from "node:test";
import assert from "node:assert/strict";
import { runServe } from "../../../../src/cli/serve.js";

function capture(t) {
  const originalError = console.error;
  const originalExit = process.exit;
  const originalHarness = process.env.WINCH_HARNESS;
  const errors = [];
  const exits = [];
  console.error = (...args) => errors.push(args.join(" "));
  process.exit = (code) => {
    exits.push(code);
    throw new Error(`exit:${code}`);
  };
  t.after(() => {
    console.error = originalError;
    process.exit = originalExit;
    if (originalHarness === undefined) delete process.env.WINCH_HARNESS;
    else process.env.WINCH_HARNESS = originalHarness;
  });
  return { errors, exits };
}

test("runServe rejects unknown flags, missing mode and invalid transports", async (t) => {
  const { errors, exits } = capture(t);
  let opened = 0;
  const openStore = () => { opened += 1; return {}; };

  await assert.rejects(() => runServe({ rest: ["--bogus"], openStore, plan: {} }), /exit:2/);
  assert.match(errors.at(-1), /usage: winch serve/);

  await assert.rejects(() => runServe({ rest: [], openStore, plan: {} }), /exit:2/);
  assert.match(errors.at(-1), /usage: winch serve/);

  await assert.rejects(() => runServe({ rest: ["--mcp", "sse"], openStore, plan: {} }), /exit:2/);
  assert.match(errors.at(-1), /--mcp must be stdio or http, got "sse"/);

  assert.deepEqual(exits, [2, 2, 2]);
  assert.equal(opened, 0);
});

test("runServe validates the port range before opening the store", async (t) => {
  const { errors, exits } = capture(t);
  let opened = 0;
  const openStore = () => { opened += 1; return {}; };
  for (const port of ["0", "65536", "abc"]) {
    await assert.rejects(
      () => runServe({ rest: ["--mcp", "http", "--port", port], openStore, plan: {} }),
      /exit:2/,
    );
  }
  assert.deepEqual(exits, [2, 2, 2]);
  assert.match(errors[0], /--port must be 1-65535, got "0"/);
  assert.equal(opened, 0);
});

test("runServe stdio refuses an undeclared harness before opening the store", async (t) => {
  const { errors, exits } = capture(t);
  delete process.env.WINCH_HARNESS;
  let opened = 0;
  await assert.rejects(
    () => runServe({
      rest: ["--mcp", "stdio"],
      openStore: () => { opened += 1; return {}; },
      plan: {},
    }),
    /exit:2/,
  );
  assert.deepEqual(exits, [2]);
  assert.match(errors[0], /WINCH_HARNESS|harness/i);
  assert.equal(opened, 0);
});
