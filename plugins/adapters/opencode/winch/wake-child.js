// wake-child.js — spawn bookkeeping and settle window for wake children.
// Extracted from index.js for the function-size gates.

import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";

// The record lets a later process reap a wake child whose owner died first.
export function writeWakeRecord({ file, stateDir, child, agent, message, logger }) {
  if (!file) return;
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ pid: child.pid, ownerPid: process.pid, agent, message }));
  } catch (err) {
    logger?.warn?.(`winch: wake record not written: ${err?.message ?? err}`);
  }
}

export function childResult(child, file, forget, resolve, reject) {
  let stderr = "";
  child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-2000); });
  child.on("error", (err) => { forget(); reject(err); });
  child.on("exit", (code) => {
    forget();
    code === 0 ? resolve() : reject(new Error(`exit ${code}${stderr ? `: ${stderr.trim().split("\n").slice(-2).join(" | ")}` : ""}`));
  });
}

// The window frees only when the child reports its exit.
export const settleIn = ({ dispatchUrl, bearer, consumerId, logger }) => {
  const settleUrl = dispatchUrl ? `${String(dispatchUrl).replace(/\/+$/, "")}/dispatch/notify` : null;
  return ({ admissionId = null, itemId = null, attemptId = null } = {}) => {
    if (!settleUrl || (!admissionId && !itemId)) return;
    const headers = { "content-type": "application/json" };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    void fetch(settleUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "settle", admissionId, itemId, attemptId, consumerId }),
      signal: AbortSignal.timeout(3000),
    }).catch((err) => logger?.warn?.(`winch: settle ${admissionId ?? itemId} failed: ${err?.message ?? err}`));
  };
};

export const wakeIn = ({ spawnWake, inflight, settle }) =>
  ({ agent, message, key = null, admissionId = null, itemId = null, attemptId = null, cwd = null }) => {
    if (key && inflight.has(key)) return Promise.resolve({ deduped: true });
    if (key) inflight.add(key);
    return spawnWake({ agent, message, cwd }).finally(() => {
      if (key) inflight.delete(key);
      settle({ admissionId, itemId, attemptId });
    });
  };
