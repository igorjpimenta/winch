// cli.js — `winch plugins github login|status|logout`. The command never
// prints a token, ciphertext or key; diagnostics are redacted before
// reaching stderr.

import { parseArgs } from "node:util";
import {
  HOST,
  deleteTokenRow,
  evaluateCredentials,
  parseTokenKey,
  readTokenRow,
} from "./tokens.js";
import { ensureTokenKey, resolveTokenKey, TOKEN_KEY_ENV } from "./custody.js";
import {
  redact,
  runDeviceLoginFlow,
} from "./oauth.js";
import { parsePollMs, readSyncLease } from "./poll.js";
import { listGitHubRepos } from "./sync.js";
import { PLUGIN_VERSION } from "./migrations.js";

const USAGE = "usage: winch plugins github (login [--no-open] [--yes]|status|logout [--host github.com])";

function writeJson(stdout, value) {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function secretList(env) {
  return [env?.WINCH_GITHUB_TOKEN_KEY].filter(Boolean);
}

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

// Issue-consent for login. Nothing to recover means the operator is about to
// mint a fresh credential, so the terminal asks before any GitHub request.
// Returns true (proceed), false (declined), null (stdin cannot answer).
function readAnswer(stdin) {
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.pause();
      resolve(value);
    };
    const onData = (chunk) => {
      buffer += chunk;
      if (buffer.includes("\n")) finish(buffer.trim());
    };
    const onEnd = () => finish(buffer.trim());
    stdin.resume();
    stdin.on("data", onData);
    stdin.on("end", onEnd);
  });
}

const ACCEPT_RE = /^(y|yes)$/i;

async function confirmIssueToken({ stdout }) {
  if (!process.stdin.isTTY) return null;
  stdout.write(`No stored ${HOST} token to recover — issue a new one now? [y/N] `);
  return ACCEPT_RE.test(await readAnswer(process.stdin));
}

export async function runGithubCommand(argv = [], ctx = {}) {
  const {
    env = process.env,
    logger,
    openStore,
    stdout = process.stdout,
    stderr = process.stderr,
    confirm = null,
    pluginInfo = null,
  } = ctx;
  const [sub, ...args] = argv;

  if (!["login", "status", "logout"].includes(sub)) {
    stderr.write(`${USAGE}\n`);
    return 2;
  }

  if (sub === "login") {
    let values;
    try {
      ({ values } = parseArgs({
        args,
        options: { "no-open": { type: "boolean" }, yes: { type: "boolean" } },
        allowPositionals: false,
      }));
    } catch {
      stderr.write("usage: winch plugins github login [--no-open] [--yes]\n");
      return 2;
    }
    try {
      await ensureTokenKey({ env });
      const keyInfo = parseTokenKey(env);
      if (!keyInfo.ok) throw new Error(`plugin disabled: ${keyInfo.reason}`);
    } catch (err) {
      stderr.write(`winch: ${redact(String(err?.message ?? err?.custodyMessage ?? err), secretList(env))}\n`);
      return 1;
    }
    let store = null;
    try {
      store = openStore();
      const state = evaluateCredentials({ store, env, host: HOST });
      if (state.connected) {
        const row = readTokenRow(store, HOST);
        stderr.write(`winch: already connected to ${HOST}${row?.account_login ? ` as ${row.account_login}` : ""} — nothing to recover; run 'winch plugins github logout' before authenticating again\n`);
        return 1;
      }
      const confirmed = values.yes
        ? true
        : ctx.confirm
          ? Boolean(await ctx.confirm())
          : await confirmIssueToken({ stdout });
      if (confirmed !== true) {
        stderr.write(confirmed === null
          ? `winch: stdin cannot answer the confirmation — run interactively or pass --yes\n`
          : `winch: declined — no token issued\n`);
        return 1;
      }
      await runDeviceLoginFlow({
        store,
        env,
        stdout,
        stderr,
        version: PLUGIN_VERSION,
        noOpen: Boolean(values["no-open"]),
        logger,
      });
      return 0;
    } catch (err) {
      stderr.write(`winch: ${redact(String(err?.message ?? err), secretList(env))}\n`);
      return 1;
    } finally {
      try { store?.close(); } catch {}
    }
  }

  if (sub === "status") {
    try {
      parseArgs({ args, options: {}, allowPositionals: false });
    } catch {
      stderr.write("usage: winch plugins github status\n");
      return 2;
    }
    let store = null;
    try {
      store = openStore();
      let custody = null;
      try {
        const resolved = await resolveTokenKey({ env, create: false });
        if (resolved.ok) env[TOKEN_KEY_ENV] = resolved.keyHex;
        custody = { source: resolved.source, reason: resolved.reason, message: resolved.message ?? null };
      } catch (err) {
        custody = { source: null, reason: "custody_error", message: String(err?.custodyMessage ?? err?.message ?? err) };
      }
      const state = evaluateCredentials({ store, env, host: HOST });
      const row = readTokenRow(store, HOST);
      let pollMs = null;
      try { pollMs = parsePollMs(env); } catch { pollMs = null; }
      const lease = readSyncLease(store);
      const repos = listGitHubRepos(store).map((repo) => {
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
      });
      const synced = repos.map((r) => r.lastSyncedAt).filter((v) => typeof v === "number");
      const lastSyncedAt = synced.length ? Math.max(...synced) : null;
      const errors = repos.map((r) => r.lastError).filter(Boolean);
      const info = loginPluginInfo(pluginInfo ?? {});
      writeJson(stdout, {
        plugin: info,
        version: info.version,
        declaredVersion: info.declaredVersion,
        installedVersion: info.installedVersion,
        host: HOST,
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
        pollMs,
        pollIntervalMs: pollMs,
        poll: {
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
        },
        lastSyncedAt,
        lastError: errors.length ? errors[errors.length - 1] : null,
        repos,
      });
      return 0;
    } catch (err) {
      stderr.write(`winch: ${redact(String(err?.message ?? err), secretList(env))}\n`);
      return 1;
    } finally {
      try { store?.close(); } catch {}
    }
  }

  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { host: { type: "string" } },
      allowPositionals: false,
    }));
  } catch {
    stderr.write("usage: winch plugins github logout [--host github.com]\n");
    return 2;
  }
  const host = values.host ?? HOST;
  if (host !== HOST) {
    stderr.write(`winch: unsupported host ${JSON.stringify(host)} — only github.com is supported\n`);
    return 1;
  }
  let store = null;
  try {
    store = openStore();
    await ensureTokenKey({ env });
    const loggedOut = deleteTokenRow(store, HOST);
    writeJson(stdout, { host: HOST, loggedOut });
    return 0;
  } catch (err) {
    stderr.write(`winch: ${redact(String(err?.message ?? err), secretList(env))}\n`);
    return 1;
  } finally {
    try { store?.close(); } catch {}
  }
}
