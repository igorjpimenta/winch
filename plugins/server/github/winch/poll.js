// poll.js — background PR poll task and the SQLite-backed single-poller
// lease. Only the lease holder scans repos; every applied mutation is
// idempotent so lease expiry handoff cannot duplicate closures or artifacts.

import crypto from "node:crypto";
import { ensureFreshCredentials, refreshStoredCredentials } from "./oauth.js";
import { HOST, evaluateCredentials } from "./tokens.js";
import { listGitHubRepos, syncRepo } from "./sync.js";

export const POLL_LEASE_NAME = "sync";
export const DEFAULT_POLL_MS = 60_000;
export const MIN_LEASE_TTL_MS = 180_000;

export function parsePollMs(env = process.env) {
  const raw = env?.WINCH_GITHUB_POLL_MS;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_POLL_MS;
  const text = String(raw);
  if (!/^(?:0|[1-9]\d*)$/.test(text)) {
    throw new Error(`winch: WINCH_GITHUB_POLL_MS must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`winch: WINCH_GITHUB_POLL_MS is out of range: ${JSON.stringify(raw)}`);
  }
  return value;
}

export function leaseTtlMs(pollMs) {
  return Math.max(3 * pollMs, MIN_LEASE_TTL_MS);
}

export function readSyncLease(store, at = Date.now()) {
  try {
    const row = store.db.prepare(
      "SELECT name, owner, expires_at, updated_at FROM github_poll_leases WHERE name=?"
    ).get(POLL_LEASE_NAME);
    if (!row) return null;
    return {
      name: row.name,
      owner: row.owner,
      expiresAt: row.expires_at,
      updatedAt: row.updated_at,
      active: row.expires_at > at,
    };
  } catch {
    return null;
  }
}

export function acquireLease({ store, owner, ttlMs, at = Date.now() } = {}) {
  const db = store.db;
  const expiresAt = at + ttlMs;
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(
      "SELECT owner, expires_at FROM github_poll_leases WHERE name=?"
    ).get(POLL_LEASE_NAME);
    if (row && row.owner !== owner && row.expires_at > at) {
      db.exec("COMMIT");
      return false;
    }
    db.prepare(`
      INSERT INTO github_poll_leases(name, owner, expires_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        owner=excluded.owner,
        expires_at=excluded.expires_at,
        updated_at=excluded.updated_at
    `).run(POLL_LEASE_NAME, owner, expiresAt, at);
    db.exec("COMMIT");
    return true;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

export function releaseLease({ store, owner } = {}) {
  try {
    const result = store.db.prepare(
      "DELETE FROM github_poll_leases WHERE name=? AND owner=?"
    ).run(POLL_LEASE_NAME, owner);
    return result.changes > 0;
  } catch {
    return false;
  }
}

export async function pollOnce({
  store,
  logger,
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  let initial;
  try {
    initial = await ensureFreshCredentials({ store, env, host: HOST, fetchImpl, now });
  } catch (err) {
    if (err?.reason === "token_key_missing" || err?.reason === "token_key_invalid") {
      return { skipped: "disabled", reason: err.reason, error: err.custodyMessage ?? err.message, repos: [] };
    }
    const message = String(err?.message ?? err);
    logger?.warn?.(`winch: github token refresh failed: ${message}`);
    return { skipped: "error", reason: "refresh_failed", error: message, repos: [] };
  }
  if (initial.disabled) {
    return { skipped: "disabled", reason: initial.reason, repos: [] };
  }
  if (!initial.connected) {
    return { skipped: "disabled", reason: "unauthenticated", repos: [] };
  }
  return pollRepos({ store, env, fetchImpl, now, logger });
}

export function startPollTask({
  store,
  logger,
  signal,
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  const pollMs = parsePollMs(env);
  if (pollMs === 0) {
    return { active: false, stop: async () => {} };
  }
  const task = {
    store, logger, owner: crypto.randomUUID(), ttlMs: leaseTtlMs(pollMs),
    env, fetchImpl, now, stopped: false, timer: null, wakeDelay: null,
  };
  const localAbort = new AbortController();
  const current = loop(task, pollMs).catch((err) => {
    logger?.warn?.(`winch: github poll loop stopped: ${err?.message ?? err}`);
  });
  return createStopHandle({ task, signal, localAbort, current });
}

async function pollRepos({ store, env, fetchImpl, now, logger }) {
  const repos = [];
  for (const repo of listGitHubRepos(store)) {
    const creds = evaluateCredentials({ store, env, host: repo.host });
    if (creds.disabled) {
      return { skipped: "disabled", reason: creds.reason, repos };
    }
    if (!creds.connected) {
      return { skipped: "disabled", reason: "unauthenticated", repos };
    }
    const summary = await syncOneRepo({ store, repo, token: creds.token, env, fetchImpl, now, logger });
    repos.push(summary);
    if (summary.disabled) {
      return { skipped: "disabled", reason: summary.reason ?? "token_rejected", disabled: true, repos };
    }
  }
  return { skipped: null, reason: null, repos };
}

async function syncOneRepo({ store, repo, token, env, fetchImpl, now, logger }) {
  try {
    return await syncRepo({
      store,
      host: repo.host,
      owner: repo.owner,
      repo: repo.repo,
      token,
      env,
      fetchImpl,
      now,
      logger,
      refreshAuth: () => refreshStoredCredentials({ store, env, host: repo.host, fetchImpl, now }),
    });
  } catch (err) {
    const message = String(err?.message ?? err);
    logger?.warn?.(`winch: github poll failed for ${repo.key}: ${message}`);
    return { host: repo.host, owner: repo.owner, repo: repo.repo, skipped: "error", reason: "error", error: message };
  }
}

function wait(task, ms) {
  return new Promise((resolve) => {
    if (task.stopped) { resolve(); return; }
    task.timer = setTimeout(() => {
      task.timer = null;
      task.wakeDelay = null;
      resolve();
    }, ms);
    task.wakeDelay = resolve;
    if (typeof task.timer.unref === "function") task.timer.unref();
  });
}

async function cycle(task) {
  if (task.stopped) return;
  let leader = false;
  try {
    leader = acquireLease({ store: task.store, owner: task.owner, ttlMs: task.ttlMs, at: task.now() });
  } catch (err) {
    task.logger?.warn?.(`winch: github poll lease failed: ${err?.message ?? err}`);
    return;
  }
  if (!leader || task.stopped) return;
  try {
    await pollOnce({ store: task.store, logger: task.logger, env: task.env, fetchImpl: task.fetchImpl, now: task.now });
  } catch (err) {
    task.logger?.warn?.(`winch: github poll failed: ${err?.message ?? err}`);
  }
}

async function loop(task, pollMs) {
  while (!task.stopped) {
    await cycle(task);
    if (task.stopped) break;
    await wait(task, pollMs);
  }
}

function createStopHandle({ task, signal, localAbort, current }) {
  let stopPromise = null;
  const handle = {
    active: true,
    owner: task.owner,
    stop() {
      if (stopPromise) return stopPromise;
      task.stopped = true;
      localAbort.abort();
      if (task.timer) { clearTimeout(task.timer); task.timer = null; }
      if (task.wakeDelay) { const resolve = task.wakeDelay; task.wakeDelay = null; resolve(); }
      signal?.removeEventListener("abort", onAbort);
      stopPromise = (async () => {
        try {
          await current;
        } finally {
          releaseLease({ store: task.store, owner: task.owner });
        }
      })();
      return stopPromise;
    },
  };
  const onAbort = () => { void handle.stop(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  return handle;
}
