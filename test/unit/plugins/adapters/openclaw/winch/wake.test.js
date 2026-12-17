// A wake with a workspace must reach the agent turn from inside that
// workspace. The spawned process cwd alone is not enough: OpenClaw resolves the
// run cwd from the session entry, so the wake session is created with the
// workspace before the CLI starts the turn on that key.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildWake } from "../../../../../../plugins/adapters/openclaw/winch/wake.js";

function fakeCli(dir) {
  const file = path.join(dir, "fake-openclaw.mjs");
  writeFileSync(file, `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(process.env.WAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
`);
  chmodSync(file, 0o755);
  return file;
}

function awake(record) {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      try {
        resolve(JSON.parse(readFileSync(record, "utf8")));
        clearInterval(timer);
      } catch {}
    }, 25);
  });
}

test("a wake places its session in the workspace before starting the turn", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const record = path.join(dir, "record.json");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const calls = [];
  try {
    const wake = buildWake({
      cfg: { dispatchOpenclawBin: fakeCli(dir) },
      logger: null,
      placeSession: (call) => { calls.push(call); },
    });
    process.env.WAKE_RECORD = record;
    const hold = setInterval(() => {}, 25);
    try {
      await wake({ agent: "tester", message: "do the task", sessionKey: "ITM-1", cwd });
      const spawned = await awake(record);
      assert.deepEqual(calls, [{ agent: "tester", key: "agent:tester:winch:ITM-1", cwd }]);
      assert.match(spawned.argv.join(" "), /--session-key agent:tester:winch:ITM-1/);
      assert.equal(spawned.cwd, realpathSync(cwd));
    } finally {
      clearInterval(hold);
      delete process.env.WAKE_RECORD;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed session placement still starts the wake", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const record = path.join(dir, "record.json");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const warnings = [];
  try {
    const wake = buildWake({
      cfg: { dispatchOpenclawBin: fakeCli(dir) },
      logger: { warn: (line) => warnings.push(line) },
      placeSession: () => Promise.reject(new Error("no admin scope")),
    });
    process.env.WAKE_RECORD = record;
    const hold = setInterval(() => {}, 25);
    try {
      await wake({ agent: "tester", message: "do the task", sessionKey: "ITM-2", cwd });
      const spawned = await awake(record);
      assert.match(spawned.argv.join(" "), /--session-key agent:tester:winch:ITM-2/);
      assert.match(warnings[0], /not placed in .*: no admin scope/);
    } finally {
      clearInterval(hold);
      delete process.env.WAKE_RECORD;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wake without a workspace creates no session", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const record = path.join(dir, "record.json");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const calls = [];
  try {
    const wake = buildWake({
      cfg: { dispatchOpenclawBin: fakeCli(dir) },
      logger: null,
      placeSession: (call) => { calls.push(call); },
    });
    process.env.WAKE_RECORD = record;
    const hold = setInterval(() => {}, 25);
    try {
      await wake({ agent: "tester", message: "do the task", sessionKey: "ITM-3" });
      const spawned = await awake(record);
      assert.deepEqual(calls, []);
      assert.match(spawned.argv.join(" "), /--session-key agent:tester:winch:ITM-3/);
    } finally {
      clearInterval(hold);
      delete process.env.WAKE_RECORD;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
