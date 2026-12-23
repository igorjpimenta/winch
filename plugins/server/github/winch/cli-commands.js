// cli-commands.js — `winch plugins github login|status|logout`; never prints
// a token, ciphertext or key. The CLI entry re-exports runGithubCommand.

import { parseArgs } from "node:util";
import { statusPayload } from "./cli-status.js";
import {
  HOST,
  deleteTokenRow,
  evaluateCredentials,
  parseTokenKey,
  readTokenRow,
} from "./tokens.js";
import { ensureTokenKey, resolveTokenKey, TOKEN_KEY_ENV } from "./custody.js";
import { redact, runDeviceLoginFlow } from "./oauth.js";
import { VERSION as PLUGIN_VERSION } from "./version.js";

const USAGE = "usage: winch plugins github (login [--no-open] [--yes]|status|logout [--host github.com])";
const ACCEPT_RE = /^(y|yes)$/i;

function writeJson(stdout, value) {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function secretList(env) {
  return [env?.WINCH_GITHUB_TOKEN_KEY].filter(Boolean);
}

function writeFailure(stderr, env, err) {
  stderr.write(`winch: ${redact(String(err?.message ?? err?.custodyMessage ?? err), secretList(env))}\n`);
}

function closeStore(store) {
  try { store?.close(); } catch {}
}

// Login consent: true (proceed), false (declined), null (stdin cannot
// answer).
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

async function confirmIssueToken({ stdout }) {
  if (!process.stdin.isTTY) return null;
  stdout.write(`No stored ${HOST} token to recover — issue a new one now? [y/N] `);
  return ACCEPT_RE.test(await readAnswer(process.stdin));
}

function parseLoginArgs(args, stderr) {
  try {
    return parseArgs({
      args,
      options: { "no-open": { type: "boolean" }, yes: { type: "boolean" } },
      allowPositionals: false,
    }).values;
  } catch {
    stderr.write("usage: winch plugins github login [--no-open] [--yes]\n");
    return null;
  }
}

async function ensureLoginKey(env, stderr) {
  try {
    await ensureTokenKey({ env });
    const keyInfo = parseTokenKey(env);
    if (!keyInfo.ok) throw new Error(`plugin disabled: ${keyInfo.reason}`);
    return true;
  } catch (err) {
    writeFailure(stderr, env, err);
    return false;
  }
}

async function confirmLogin({ values, confirm, stdout }) {
  if (values.yes) return true;
  if (confirm) return Boolean(await confirm());
  return confirmIssueToken({ stdout });
}

function consentRefusal(stderr, confirmed) {
  if (confirmed === true) return false;
  stderr.write(confirmed === null
    ? `winch: stdin cannot answer the confirmation — run interactively or pass --yes\n`
    : `winch: declined — no token issued\n`);
  return true;
}

function rejectConnected(stderr, store, env) {
  const state = evaluateCredentials({ store, env, host: HOST });
  if (!state.connected) return false;
  const row = readTokenRow(store, HOST);
  stderr.write(`winch: already connected to ${HOST}${row?.account_login ? ` as ${row.account_login}` : ""} — nothing to recover; run 'winch plugins github logout' before authenticating again\n`);
  return true;
}

async function runLogin({ args, env, stdout, stderr, logger, openStore, confirm }) {
  const values = parseLoginArgs(args, stderr);
  if (!values) return 2;
  if (!(await ensureLoginKey(env, stderr))) return 1;
  let store = null;
  try {
    store = openStore();
    if (rejectConnected(stderr, store, env)) return 1;
    const confirmed = await confirmLogin({ values, confirm, stdout });
    if (consentRefusal(stderr, confirmed)) return 1;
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
    writeFailure(stderr, env, err);
    return 1;
  } finally {
    closeStore(store);
  }
}

function parseStatusArgs(args, stderr) {
  try {
    parseArgs({ args, options: {}, allowPositionals: false });
    return true;
  } catch {
    stderr.write("usage: winch plugins github status\n");
    return false;
  }
}

async function custodyStatus(env) {
  try {
    const resolved = await resolveTokenKey({ env, create: false });
    if (resolved.ok) env[TOKEN_KEY_ENV] = resolved.keyHex;
    return { source: resolved.source, reason: resolved.reason, message: resolved.message ?? null };
  } catch (err) {
    return { source: null, reason: "custody_error", message: String(err?.custodyMessage ?? err?.message ?? err) };
  }
}

async function runStatus({ args, env, stdout, stderr, openStore, pluginInfo }) {
  if (!parseStatusArgs(args, stderr)) return 2;
  let store = null;
  try {
    store = openStore();
    const custody = await custodyStatus(env);
    writeJson(stdout, statusPayload({ store, env, pluginInfo, custody }));
    return 0;
  } catch (err) {
    writeFailure(stderr, env, err);
    return 1;
  } finally {
    closeStore(store);
  }
}

function parseLogoutHost(args, stderr) {
  try {
    const { values } = parseArgs({
      args,
      options: { host: { type: "string" } },
      allowPositionals: false,
    });
    return values.host ?? HOST;
  } catch {
    stderr.write("usage: winch plugins github logout [--host github.com]\n");
    return null;
  }
}

async function runLogout({ args, env, stdout, stderr, openStore }) {
  const host = parseLogoutHost(args, stderr);
  if (host === null) return 2;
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
    writeFailure(stderr, env, err);
    return 1;
  } finally {
    closeStore(store);
  }
}

export async function runGithubCommand(argv = [], ctx = {}) {
  const {
    env = process.env,
    logger,
    openStore,
    stdout = process.stdout,
    stderr = process.stderr,
    pluginInfo = null,
  } = ctx;
  const [sub, ...args] = argv;
  if (!["login", "status", "logout"].includes(sub)) {
    stderr.write(`${USAGE}\n`);
    return 2;
  }
  if (sub === "login") {
    return runLogin({ args, env, stdout, stderr, logger, openStore, confirm: ctx.confirm });
  }
  if (sub === "status") {
    return runStatus({ args, env, stdout, stderr, openStore, pluginInfo });
  }
  return runLogout({ args, env, stdout, stderr, openStore });
}
