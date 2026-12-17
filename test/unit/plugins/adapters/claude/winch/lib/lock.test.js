// lock.test.js — the lockfile PID + command guard: stale or recycled PIDs are
// replaced, a live sidecar lock is reused, and release only removes our own.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  acquireLock,
  isLiveLock,
  lockPathFor,
  readLock,
  removeLockIfOwned,
  resolveStateDir,
  writeLockExclusive,
} from "../../../../../../../plugins/adapters/claude/winch/lib/lock.js";

test("state dir defaults to ~/.winch and honors WINCH_CLAUDE_STATE_DIR", () => {
  assert.equal(resolveStateDir({}, "/home/u"), path.join("/home/u", ".winch"));
  assert.equal(resolveStateDir({ WINCH_CLAUDE_STATE_DIR: " /custom/state " }, "/home/u"), "/custom/state");
  assert.equal(lockPathFor("/state"), "/state/claude-sidecar.lock");
});

test("acquireLock replaces dead or recycled PIDs and reuses a live sidecar lock", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = lockPathFor(dir);
  const deps = (alive, commandOf) => ({ alive: () => alive, commandOf: () => commandOf });

  const first = acquireLock(lockPath, { status: "ready", port: 1 }, deps(true, "node sidecar.js"));
  assert.equal(first.acquired, true);
  assert.equal(readLock(lockPath).pid, process.pid);
  assert.equal(readLock(lockPath).port, 1);

  const second = acquireLock(lockPath, { status: "ready", port: 2 }, deps(true, "node /x/sidecar.js --flag"));
  assert.equal(second.acquired, false);
  assert.equal(second.existing.port, 1, "live lock is reused");

  // Mutate the held lock to a dead PID: the next acquire replaces it.
  writeFileSync(lockPath, JSON.stringify({ status: "ready", pid: 999999, port: 9 }));
  const third = acquireLock(lockPath, { status: "ready", port: 3 }, deps(false, "node sidecar.js"));
  assert.equal(third.acquired, true);
  assert.equal(readLock(lockPath).port, 3);

  // A live PID whose command is no longer a sidecar is a recycled PID.
  writeFileSync(lockPath, JSON.stringify({ status: "ready", pid: 4242, port: 9 }));
  const fourth = acquireLock(lockPath, { status: "ready", port: 4 }, deps(true, "node /some/other.js"));
  assert.equal(fourth.acquired, true);
  assert.equal(readLock(lockPath).port, 4);
  assert.equal(isLiveLock({ pid: 4242 }, deps(true, "node /some/other.js")), false);
  assert.equal(isLiveLock({ pid: 4242 }, deps(true, "node /x/sidecar.js")), true);

  assert.equal(removeLockIfOwned(lockPath, process.pid + 1), false);
  assert.equal(existsSync(lockPath), true);
  fourth.release();
  assert.equal(existsSync(lockPath), false);
  assert.equal(readLock(lockPath), null);
});

test("writeLockExclusive refuses an existing file and an invalid lock is not live", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-claude-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = lockPathFor(dir);
  writeFileSync(lockPath, "not json");
  assert.equal(readLock(lockPath), null);
  assert.equal(isLiveLock({ pid: "x" }, { alive: () => true, commandOf: () => "node sidecar.js" }), false);
  assert.equal(writeLockExclusive(lockPath, { pid: 1 }), false);
  rmSync(lockPath);
  assert.equal(writeLockExclusive(lockPath, { status: "starting" }), true);
  assert.equal(writeLockExclusive(lockPath, { status: "starting" }), false);
});
