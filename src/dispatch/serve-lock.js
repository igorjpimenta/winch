import fs from "node:fs";

// Two pumps over one store double every hand-off: each marks the attempt
// running and posts its own wake, and a start wake and a resume wake carry
// different dedupe keys on the receiver, so both spawn a child. The lock makes
// a second pump a startup error instead of a silent duplicate.
export function claimServeLock(store, lockPath) {
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
  try {
    fs.writeFileSync(lockPath, payload, { flag: "wx" });
    return { path: lockPath, release: () => { try { fs.unlinkSync(lockPath); } catch {} } };
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
  }
  let held = null;
  try { held = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch {}
  const pid = Number(held?.pid);
  if (Number.isInteger(pid) && pid > 0) {
    let alive = true;
    try { process.kill(pid, 0); } catch (err) { alive = err?.code === "EPERM"; }
    if (alive) throw new Error(`winch: another dispatch pump is serving this store (pid ${pid}); stop it first`);
  }
  fs.writeFileSync(lockPath, payload);
  return { path: lockPath, release: () => { try { fs.unlinkSync(lockPath); } catch {} } };
}
