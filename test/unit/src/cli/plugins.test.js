import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDoctorCommand, runPluginsCommand } from "../../../../src/cli/plugins.js";

function capture(t) {
  const originalLog = console.log;
  const originalError = console.error;
  const originalExit = process.exit;
  const originalHome = process.env.HOME;
  const logs = [];
  const errors = [];
  const exits = [];
  console.log = (...args) => logs.push(args.join(" "));
  console.error = (...args) => errors.push(args.join(" "));
  process.exit = (code) => {
    exits.push(code);
    throw new Error(`exit:${code}`);
  };
  t.after(() => {
    console.log = originalLog;
    console.error = originalError;
    process.exit = originalExit;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });
  return { logs, errors, exits };
}

test("runDoctorCommand rejects unknown flags with the usage line", async (t) => {
  const { errors, exits } = capture(t);
  await assert.rejects(() => runDoctorCommand({ rest: ["--bogus"] }), /exit:2/);
  assert.deepEqual(exits, [2]);
  assert.match(errors[0], /usage: winch doctor/);
});

test("runDoctorCommand prints the doctor result and leaves the exit code alone when ok", async (t) => {
  const { logs } = capture(t);
  const dir = mkdtempSync(path.join(tmpdir(), "winch-doctor-cli-"));
  process.env.HOME = dir;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = process.exitCode;
  await runDoctorCommand({ rest: [] });
  const result = JSON.parse(logs[0]);
  assert.equal(result.ok, true);
  assert.equal(process.exitCode, before);
});

test("runPluginsCommand forwards args and context to the plugin namespace", async (t) => {
  capture(t);
  const seen = [];
  const plan = {
    commands: new Map([["github", async (args, ctx) => {
      seen.push({ args, ctx });
      return 3;
    }]]),
    plugins: [{ name: "github" }],
  };
  const openStore = () => ({});
  const logger = { info() {} };
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  await runPluginsCommand({ rest: ["github", "login", "--no-open"], plan, logger, openStore });
  assert.deepEqual(seen[0].args, ["login", "--no-open"]);
  assert.equal(seen[0].ctx.env, process.env);
  assert.equal(seen[0].ctx.logger, logger);
  assert.equal(typeof seen[0].ctx.openStore, "function");
  assert.equal(typeof seen[0].ctx.stdout.write, "function");
  assert.equal(typeof seen[0].ctx.stderr.write, "function");
  assert.equal(process.exitCode, 3);
});

test("runPluginsCommand refuses missing and unknown namespaces", async (t) => {
  const { errors, exits } = capture(t);
  await assert.rejects(
    () => runPluginsCommand({ rest: [], plan: { commands: new Map(), plugins: [] } }),
    /exit:2/,
  );
  assert.match(errors[0], /usage: winch plugins <namespace>/);

  await assert.rejects(
    () => runPluginsCommand({ rest: ["typo"], plan: { commands: new Map(), plugins: [{ name: "github" }] } }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /unknown plugin command namespace "typo" \(loaded: github\)/);

  await assert.rejects(
    () => runPluginsCommand({ rest: ["typo"], plan: { commands: new Map(), plugins: [] } }),
    /exit:2/,
  );
  assert.match(errors.at(-1), /\(no plugins loaded\)/);
  assert.deepEqual(exits, [2, 2, 2]);
});

test("runPluginsCommand reports handler failures on stderr and sets exit code 1", async (t) => {
  const { errors } = capture(t);
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  const plan = {
    commands: new Map([["github", async () => { throw new Error("login failed"); }]]),
    plugins: [{ name: "github" }],
  };
  await runPluginsCommand({ rest: ["github", "login"], plan, logger: {}, openStore: () => ({}) });
  assert.match(errors.at(-1), /winch: plugins github failed: login failed/);
  assert.equal(process.exitCode, 1);
});
