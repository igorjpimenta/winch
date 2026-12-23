import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveTuiEntry, runTui } from "../../../../src/cli/tui.js";

const TUI_ENTRY = path.join("bin", "winch-tui.js");

function touchEntry(dir) {
  const entry = path.join(dir, TUI_ENTRY);
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, "#!/bin/sh\nexit 0\n");
  return entry;
}

function fakeSpawn(result) {
  const calls = [];
  const spawnImpl = (entry, args, options) => {
    const child = new EventEmitter();
    calls.push({ entry, args, options });
    setImmediate(() => child.emit("exit", result.code, result.signal));
    return child;
  };
  return { calls, spawnImpl };
}

function captureExit(t) {
  const originalError = console.error;
  const originalExit = process.exit;
  const errors = [];
  console.error = (...args) => errors.push(args.join(" "));
  process.exit = (code) => {
    errors.push(`exit:${code}`);
    throw new Error(`exit:${code}`);
  };
  t.after(() => {
    console.error = originalError;
    process.exit = originalExit;
  });
  return errors;
}

test("resolveTuiEntry prefers the checkout package, then sibling, then ~/.winch", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "winch-tui-entry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const coreRoot = path.join(root, "core");
  const home = path.join(root, "home");
  const local = touchEntry(path.join(coreRoot, "plugins", "server", "tui", "winch"));
  assert.equal(resolveTuiEntry({ coreRoot, home }), local);

  const siblingRoot = path.join(root, "prefix");
  const sibling = touchEntry(path.join(siblingRoot, "winch-tui"));
  assert.equal(resolveTuiEntry({ coreRoot: path.join(siblingRoot, "winch"), home }), sibling);

  const installed = touchEntry(path.join(home, ".winch", "node_modules", "@igorjpimenta", "winch-tui"));
  assert.equal(resolveTuiEntry({ coreRoot: path.join(root, "empty"), home }), installed);
});

test("runTui spawns the installed entry with forwarded args and inherited stdio", async (t) => {
  const spawn = fakeSpawn({ code: 0, signal: null });
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  await runTui({
    rest: ["--url", "http://127.0.0.1:40000"],
    spawnImpl: spawn.spawnImpl,
    resolveEntry: () => "/opt/winch-tui/bin/winch-tui.js",
    env: { WINCH_BEARER: "test" },
  });
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].entry, "/opt/winch-tui/bin/winch-tui.js");
  assert.deepEqual(spawn.calls[0].args, ["--url", "http://127.0.0.1:40000"]);
  assert.equal(spawn.calls[0].options.stdio, "inherit");
  assert.deepEqual(spawn.calls[0].options.env, { WINCH_BEARER: "test" });
  assert.equal(process.exitCode, before);
});

test("runTui propagates a child exit code", async (t) => {
  const spawn = fakeSpawn({ code: 7, signal: null });
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  await runTui({
    spawnImpl: spawn.spawnImpl,
    resolveEntry: () => "/opt/winch-tui/bin/winch-tui.js",
  });
  assert.equal(process.exitCode, 7);
});

test("runTui refuses to launch when the package is missing", async (t) => {
  const errors = captureExit(t);
  await assert.rejects(
    () => runTui({ resolveEntry: () => null }),
    /exit:1/,
  );
  assert.match(errors[0], /@igorjpimenta\/winch-tui is not installed/);
});

test("runTui reports a spawn failure", async (t) => {
  const errors = captureExit(t);
  const spawnImpl = () => {
    const child = new EventEmitter();
    setImmediate(() => child.emit("error", new Error("ENOENT")));
    return child;
  };
  await assert.rejects(
    () => runTui({ spawnImpl, resolveEntry: () => "/missing/winch-tui.js" }),
    /exit:1/,
  );
  assert.match(errors[0], /failed to launch @igorjpimenta\/winch-tui: ENOENT/);
});
