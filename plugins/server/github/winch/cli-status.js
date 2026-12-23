// cli-status.js — the status payload for `winch plugins github status`:
// credential state, poll config, sync cursors and lease summary without
// exposing token material.

import { HOST, evaluateCredentials, readTokenRow } from "./tokens.js";
import { parsePollMs, readSyncLease } from "./poll.js";
import { listGitHubRepos } from "./sync.js";
import { VERSION as PLUGIN_VERSION } from "./version.js";

function safeCursor(store, repo) {
  try {
    return store.db.prepare(
      "SELECT * FROM github_sync_cursors WHERE host=? AND owner=? AND repo=?"
    ).get(repo.host, repo.owner, repo.repo) ?? null;
  } catch {
    return null;
  }
}

function loginPluginInfo(pluginInfo = {}) {
  return {
    name: pluginInfo.name ?? "github",
    version: pluginInfo.version ?? PLUGIN_VERSION,
    declaredVersion: pluginInfo.declaredVersion ?? PLUGIN_VERSION,
    installedVersion: pluginInfo.installedVersion ?? PLUGIN_VERSION,
    packageName: pluginInfo.packageName ?? "@igorjpimenta/winch-github",
    coreVersion: pluginInfo.coreVersion ?? null,
  };
}

function repoStatusRow(store, repo) {
  const cursor = safeCursor(store, repo);
  return {
    host: repo.host,
    owner: repo.owner,
    repo: repo.repo,
    remote: repo.key,
    repoKey: repo.key,
    cursorUpdatedAt: cursor?.cursor_updated_at ?? null,
    lastSyncedAt: cursor?.last_synced_at ?? null,
    lastError: cursor?.last_error ?? null,
    backoffUntil: cursor?.backoff_until ?? null,
  };
}

function repoStatus(store) {
  const repos = listGitHubRepos(store).map((repo) => repoStatusRow(store, repo));
  const synced = repos.map((r) => r.lastSyncedAt).filter((v) => typeof v === "number");
  const errors = repos.map((r) => r.lastError).filter(Boolean);
  return {
    repos,
    lastSyncedAt: synced.length ? Math.max(...synced) : null,
    lastError: errors.length ? errors[errors.length - 1] : null,
  };
}

function pollStatus(pollMs, lease) {
  return {
    intervalMs: pollMs,
    enabled: pollMs === null ? false : pollMs !== 0,
    lease: lease
      ? {
          owner: lease.owner,
          expiresAt: lease.expiresAt,
          updatedAt: lease.updatedAt,
          active: lease.active,
        }
      : null,
  };
}

function credentialFields({ state, row, custody }) {
  return {
    connected: state.connected,
    disabled: state.disabled,
    reason: state.reason ?? null,
    accountLogin: row?.account_login ?? null,
    invalidatedAt: row?.invalidated_at ?? null,
    keyFingerprint: state.keyFingerprint ?? null,
    custody,
    tokenExpiresAt: state.tokenExpiresAt ?? null,
    refreshTokenExpiresAt: state.refreshTokenExpiresAt ?? null,
    hasRefreshToken: Boolean(state.refreshToken),
  };
}

export function statusPayload({ store, env, pluginInfo, custody }) {
  const state = evaluateCredentials({ store, env, host: HOST });
  const row = readTokenRow(store, HOST);
  let pollMs = null;
  try { pollMs = parsePollMs(env); } catch { pollMs = null; }
  const lease = readSyncLease(store);
  const info = loginPluginInfo(pluginInfo ?? {});
  const status = repoStatus(store);
  return {
    plugin: info,
    version: info.version,
    declaredVersion: info.declaredVersion,
    installedVersion: info.installedVersion,
    host: HOST,
    ...credentialFields({ state, row, custody }),
    pollMs,
    pollIntervalMs: pollMs,
    poll: pollStatus(pollMs, lease),
    lastSyncedAt: status.lastSyncedAt,
    lastError: status.lastError,
    repos: status.repos,
  };
}
