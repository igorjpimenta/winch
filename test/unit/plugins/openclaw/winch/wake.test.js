// A wake with a workspace must reach the agent turn from inside that
// workspace. The spawned process cwd alone is not enough: OpenClaw resolves the
// run cwd from the session entry, so the wake session is created with the
// workspace before the CLI starts the turn on that key.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildWake } from "../../../../../plugins/openclaw/winch/wake.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeCli(dir, body = `import { writeFileSync } from "node:fs";
writeFileSync(process.env.WAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
`) {
  const file = path.join(dir, "fake-openclaw.mjs");
  writeFileSync(file, `#!${process.execPath}\n${body}`);
  chmodSync(file, 0o755);
  return file;
}

async function deadPid() {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  const pid = child.pid;
  await once(child, "exit");
  return pid;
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
  const stateDir = path.join(dir, "state");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const calls = [];
  try {
    const wake = buildWake({
      cfg: { dispatchOpenclawBin: fakeCli(dir) },
      logger: null,
      stateDir,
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
      assert.deepEqual(readdirSync(stateDir), [], "wake record is removed on exit");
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
  const stateDir = path.join(dir, "state");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const warnings = [];
  try {
    const wake = buildWake({
      cfg: { dispatchOpenclawBin: fakeCli(dir) },
      logger: { warn: (line) => warnings.push(line) },
      stateDir,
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
  const stateDir = path.join(dir, "state");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const calls = [];
  try {
    const wake = buildWake({
      cfg: { dispatchOpenclawBin: fakeCli(dir) },
      logger: null,
      stateDir,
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

test("reaps only wake children whose spawning owner is gone", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const stateDir = path.join(dir, "state");
  const bin = fakeCli(dir, "setInterval(() => {}, 1000);\n");
  const alive = spawn(bin, ["agent", "--agent", "tester", "--message", "ITM-alive"], { detached: true, stdio: "ignore" });
  const orphan = spawn(bin, ["agent", "--agent", "tester", "--message", "ITM-orphan"], { detached: true, stdio: "ignore" });
  try {
    await sleep(120); // let both exec so their command line is readable
    const owner = await deadPid();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, `wake-${process.pid}-${alive.pid}.json`),
      JSON.stringify({ pid: alive.pid, ownerPid: process.pid, agent: "tester", message: "ITM-alive" }),
    );
    writeFileSync(
      path.join(stateDir, `wake-${owner}-${orphan.pid}.json`),
      JSON.stringify({ pid: orphan.pid, ownerPid: owner, agent: "tester", message: "ITM-orphan" }),
    );

    const wake = buildWake({ cfg: { dispatchOpenclawBin: bin }, logger: null, stateDir });
    assert.equal(wake.reapOrphans(), 1);
    await once(orphan, "exit");
    assert.equal(alive.exitCode, null, "a child of a live owner must keep running");
    assert.equal(alive.signalCode, null);
  } finally {
    alive.kill("SIGKILL");
    orphan.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drops records whose child already exited", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-wake-"));
  const stateDir = path.join(dir, "state");
  try {
    const child = await deadPid();
    const owner = await deadPid();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, `wake-${owner}-${child}.json`),
      JSON.stringify({ pid: child, ownerPid: owner, agent: "tester", message: "ITM-gone" }),
    );
    const wake = buildWake({ cfg: { dispatchOpenclawBin: fakeCli(dir) }, logger: null, stateDir });
    assert.equal(wake.reapOrphans(), 0);
    assert.deepEqual(readdirSync(stateDir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
