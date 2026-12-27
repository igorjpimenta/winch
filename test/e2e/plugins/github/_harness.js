// GitHub plugin edge E2E: real CLI/server processes, real SQLite, real git;
// only network calls are stubbed by _fetch_stub.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadPlugins } from "../../../../src/plugins/loader.js";
import { createStore } from "../../../../src/store/index.js";
import {
  HOST,
  evaluateCredentials,
  parseTokenKey,
  readTokenRow,
  writeTokenRow,
} from "../../../../plugins/server/github/winch/tokens.js";

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const BIN = path.join(ROOT, "bin", "winch.js");
const PLUGIN_DIR = path.join(ROOT, "plugins", "server", "github", "winch");
const PLUGIN_VERSION = JSON.parse(readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8")).version;
const STUB = pathToFileURL(path.join(import.meta.dirname, "_fetch_stub.mjs")).href;
const TOKEN_KEY = "1111111111111111111111111111111111111111111111111111111111111111";
const CLIENT_ID = "Ov23lib5oh6nQrYI2HhJ";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const DEVICE_URL = "https://github.com/login/device/code";
const API = "https://api.github.com";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeEnv(home, dbPath, overrides = {}) {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    WINCH_DB: dbPath,
    WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY,
    WINCH_GITHUB_POLL_MS: "0",
    // Keyring children run with the passwd home, so a child with no env
    // key would touch the operator's real keychain: opt out unless a
    // test is deliberately exercising custody.
    WINCH_GITHUB_CUSTODY: "off",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-gh-e2e-"));
  const home = path.join(dir, "home");
  mkdirSync(path.join(home, ".winch"), { recursive: true });
  writeFileSync(
    path.join(home, ".winch", "plugins.json"),
    JSON.stringify({ plugins: { [PLUGIN_DIR]: PLUGIN_VERSION } }),
  );
  const dbPath = path.join(dir, "store.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, home, dbPath };
}

async function withStore(home, dbPath, fn) {
  const plan = await loadPlugins({ home });
  const store = createStore({ dbPath, plugins: plan });
  try {
    return await fn(store, plan);
  } finally {
    store.close();
  }
}

function seedTask(store) {
  const epic = store.epic.create({ title: "Epic", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "Story", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id,
    title: "Task",
    status: "in_progress",
    assigned: "build",
    assigneeHarness: "opencode",
  });
  return { epic, story, task };
}

function seedToken(store, {
  token = "gho_seed_token",
  refreshToken = "ghr_seed_refresh",
  tokenExpiresAt = Date.now() + 8 * 60 * 60_000,
  refreshTokenExpiresAt = Date.now() + 30 * 24 * 60 * 60_000,
  accountLogin = "octocat",
  host = HOST,
} = {}) {
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  return writeTokenRow(store, {
    host,
    token,
    tokenType: "bearer",
    scope: "repo read:user",
    refreshToken,
    tokenExpiresAt,
    refreshTokenExpiresAt,
    accountLogin,
    keyInfo,
    at: Date.now(),
  });
}

function writeScript(dir, rules) {
  const script = path.join(dir, `fetch-script-${Math.random().toString(16).slice(2)}.json`);
  const log = `${script}.log`;
  writeFileSync(script, JSON.stringify(rules, null, 2));
  return { script, log };
}

function readLog(log) {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function runCli(env, args, { stub = null, timeout = 30_000 } = {}) {
  const nodeArgs = [...(stub ? ["--import", STUB] : []), BIN, ...args];
  const r = spawnSync(process.execPath, nodeArgs, {
    encoding: "utf8",
    env: stub ? { ...env, WINCH_E2E_FETCH_SCRIPT: stub.script, WINCH_E2E_FETCH_LOG: stub.log } : env,
    timeout,
  });
  return { code: r.status ?? 1, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

function okCli(env, args, opts) {
  const r = runCli(env, args, opts);
  assert.equal(r.code, 0, `${args.join(" ")} exited ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  return r.stdout ? JSON.parse(r.stdout) : null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function buildMcpEnv({ home, dbPath, tokenKey, stub, overrides }) {
  const env = makeEnv(home, dbPath, {
    WINCH_BEARER: "e2e-bearer",
    WINCH_HARNESS: "opencode",
    WINCH_GITHUB_TOKEN_KEY: tokenKey,
    ...overrides,
  });
  if (stub) {
    env.WINCH_E2E_FETCH_SCRIPT = stub.script;
    env.WINCH_E2E_FETCH_LOG = stub.log;
  }
  return env;
}

function spawnMcpServer(port, env, stub) {
  const args = [
    ...(stub ? ["--import", STUB] : []),
    BIN, "serve", "--mcp", "http", "--port", String(port), "--host", "127.0.0.1",
  ];
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const state = { stderr: "", exited: false, exitCode: null };
  child.stderr.on("data", (chunk) => { state.stderr += String(chunk); });
  child.once("exit", (code) => { state.exited = true; state.exitCode = code; });
  return { child, state };
}

async function waitHealthy({ child, state, port }) {
  const base = `http://127.0.0.1:${port}`;
  // A cold start on a runner (node boot, better-sqlite3 load, plugin import)
  // is legitimately slow; the deadline only guards a hang.
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (state.exited) throw new Error(`mcp server exited ${state.exitCode}\n${state.stderr}`);
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch {}
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`mcp server did not become healthy\n${state.stderr}`);
    }
    await sleep(50);
  }
  return base;
}

async function connectMcpClient(base) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: {
      headers: {
        Authorization: "Bearer e2e-bearer",
        "X-Winch-Harness": "opencode",
      },
    },
  });
  const client = new Client({ name: "winch-e2e", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

async function stopMcpChild(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(2000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function startMcp(t, { home, dbPath, tokenKey = TOKEN_KEY, stub = null, overrides = {} }) {
  const port = await freePort();
  const env = buildMcpEnv({ home, dbPath, tokenKey, stub, overrides });
  const { child, state } = spawnMcpServer(port, env, stub);
  const base = await waitHealthy({ child, state, port });
  const client = await connectMcpClient(base);
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    try { await client.close(); } catch {}
    await stopMcpChild(child);
    // A mid-test crash only surfaces as fetch failed — keep the stderr.
    if (child.exitCode !== null && child.exitCode !== 0 && state.stderr) {
      try { writeFileSync(`${dbPath}.mcp-stderr.log`, state.stderr); } catch {}
    }
  }
  t.after(stop);
  return { base, client, stop, stderr: () => state.stderr };
}

async function callTool(client, name, args, { agent = "build", session = "ses-e2e" } = {}) {
  let res;
  try {
    res = await client.callTool({
      name,
      arguments: { ...args, winch_agent: agent, winch_session: session },
    });
  } catch (err) {
    // undici hides the real reason in err.cause; the SDK rethrows it bare.
    const chain = [];
    for (let cause = err; cause && chain.length < 6; cause = cause.cause) {
      chain.push(`${cause.name ?? "Error"}: ${cause.message ?? cause.code ?? String(cause)}`);
    }
    throw new Error(`${name} transport failed: ${chain.join(" <- ")}`, { cause: err });
  }
  const text = (res.content ?? [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
  return { isError: res.isError === true, text };
}

function jsonCall(result, label = "tool") {
  assert.equal(result.isError, false, `${label} failed: ${result.text}`);
  return JSON.parse(result.text);
}

const GIT_ISOLATED = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "winch-e2e",
  GIT_AUTHOR_EMAIL: "winch@e2e.invalid",
  GIT_COMMITTER_NAME: "winch-e2e",
  GIT_COMMITTER_EMAIL: "winch@e2e.invalid",
};

function git(args, { cwd = undefined, env = GIT_ISOLATED } = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export {
  API,
  BIN,
  CLIENT_ID,
  DEVICE_URL,
  GIT_ISOLATED,
  HOST,
  PLUGIN_DIR,
  PLUGIN_VERSION,
  ROOT,
  STUB,
  TOKEN_KEY,
  TOKEN_URL,
  callTool,
  git,
  jsonCall,
  makeEnv,
  okCli,
  readLog,
  runCli,
  seedTask,
  seedToken,
  setup,
  sleep,
  startMcp,
  withStore,
  writeScript,
};
