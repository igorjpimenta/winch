import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  commandUsesGh,
  detectGhInvocation,
  postToolUse,
  reportGhInvocation,
  toolUseBody,
} from "../../../../../plugins/adapters/shared/tool-use.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("detects gh at command positions and through common shell wrappers", () => {
  for (const command of [
    "gh pr create --fill",
    "git status && gh pr view 42",
    "echo \"$(gh pr view --json number)\"",
    "echo `gh api user`",
    "bash -lc 'gh repo view'",
    "FOO=1 sudo gh api user",
    "command gh pr list",
    "2>&1 gh --version",
    "/opt/homebrew/bin/gh --version",
    "git status | xargs -0 gh pr list",
    "eval 'gh pr list'",
    "sh -c \"gh issue list\"",
  ]) {
    assert.equal(commandUsesGh(command), true, `expected detection: ${command}`);
  }
});

test("ignores gh as data, arguments, paths or unrelated executables", () => {
  for (const command of [
    "echo gh",
    "echo \"gh pr create\"",
    "grep gh README.md",
    "git commit -m \"gh pr create\"",
    "cat gh.txt",
    "github-cli --version",
    "npm test",
    "",
    "   ",
  ]) {
    assert.equal(commandUsesGh(command), false, `expected no detection: ${command}`);
  }
});

test("detectGhInvocation reads command-like fields and returns the trimmed command", () => {
  assert.deepEqual(detectGhInvocation("bash", { command: "  gh pr view  " }), {
    tool: "gh",
    command: "gh pr view",
  });
  assert.deepEqual(detectGhInvocation("exec", { cmd: "gh --version" }), {
    tool: "gh",
    command: "gh --version",
  });
  assert.deepEqual(detectGhInvocation("shell", "gh api user"), { tool: "gh", command: "gh api user" });
  assert.equal(detectGhInvocation("bash", { command: "git status" }), null);
  assert.equal(detectGhInvocation("read", { path: "gh.txt" }), null);
  assert.equal(detectGhInvocation("bash", null), null);
});

test("toolUseBody keys harness:agent:session and carries optional callRef", () => {
  assert.deepEqual(
    toolUseBody({
      harness: "opencode",
      agent: "build",
      session: "ses_1",
      tool: "gh",
      command: " gh pr view ",
      callRef: "call_1",
    }),
    { sessionKey: "opencode:build:ses_1", tool: "gh", command: "gh pr view", callRef: "call_1" },
  );
  assert.equal(toolUseBody({ harness: "opencode", agent: null, session: "s", tool: "gh", command: "gh" }), null);
});

function ghReportInput(calls) {
  return {
    toolName: "bash",
    args: { command: "git status && gh pr view" },
    harness: "opencode",
    agent: "build",
    session: "ses_1",
    callRef: "call_1",
    baseUrl: "http://127.0.0.1:1234",
    token: "tok",
    fetchImpl: async (url, opts) => { calls.push({ url, opts }); return { ok: true }; },
  };
}

function skipReportInput(args) {
  return {
    toolName: "bash",
    args,
    harness: "opencode",
    agent: null,
    session: "ses_1",
    fetchImpl: async () => { throw new Error("should not post"); },
  };
}

test("reportGhInvocation posts /tool-use fire-and-forget and skips unattributed calls", async () => {
  const calls = [];
  const body = reportGhInvocation(ghReportInput(calls));
  assert.deepEqual(body, {
    sessionKey: "opencode:build:ses_1",
    tool: "gh",
    command: "git status && gh pr view",
    callRef: "call_1",
  });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:1234/tool-use");
  assert.equal(calls[0].opts.headers.authorization, "Bearer tok");

  assert.equal(reportGhInvocation(skipReportInput({ command: "gh --version" })), null);

  const benign = reportGhInvocation({
    toolName: "bash",
    args: { command: "git status" },
    harness: "opencode",
    agent: "build",
    session: "ses_1",
    fetchImpl: async () => { throw new Error("should not post"); },
  });
  assert.equal(benign, null);
});

test("postToolUse swallows non-ok and network failures", async () => {
  const logs = [];
  const logger = { warn: (line) => logs.push(line) };
  const rejected = await postToolUse({
    baseUrl: "http://127.0.0.1:1234",
    body: { sessionKey: "x" },
    fetchImpl: async () => ({ ok: false, status: 503 }),
    logger,
  });
  assert.equal(rejected, false);
  assert.match(logs[0], /tool-use report 503/);

  const failed = await postToolUse({
    baseUrl: "http://127.0.0.1:1234",
    body: { sessionKey: "x" },
    fetchImpl: async () => { throw new Error("down"); },
    logger,
  });
  assert.equal(failed, false);
  assert.match(logs[1], /tool-use report failed: down/);
});

const ADAPTERS_DIR = path.resolve(import.meta.dirname, "../../../../../plugins/adapters");
const CANONICAL = path.join(ADAPTERS_DIR, "shared", "tool-use.js");

function adapterNames() {
  return readdirSync(ADAPTERS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "shared")
    .map((entry) => entry.name)
    .sort();
}

test("every adapter ships the canonical gh tool-use module and wires it into its hooks", () => {
  const adapters = adapterNames();
  assert.ok(adapters.length >= 2, `expected shipped adapters, found: ${adapters.join(", ")}`);
  const canonical = readFileSync(CANONICAL, "utf8");

  for (const name of adapters) {
    const dir = path.join(ADAPTERS_DIR, name, "winch");
    const modulePath = path.join(dir, "tool-use.js");
    assert.ok(existsSync(modulePath), `${name}: missing winch/tool-use.js`);
    assert.equal(
      readFileSync(modulePath, "utf8"),
      canonical,
      `${name}: tool-use.js drifted from plugins/adapters/shared/tool-use.js`,
    );

    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    assert.ok(pkg.files?.includes("tool-use.js"), `${name}: package.json files must include tool-use.js`);

    const entry = readFileSync(path.join(dir, "index.js"), "utf8");
    assert.match(entry, /from "\.\/tool-use\.js"/, `${name}: index.js must import ./tool-use.js`);
    assert.match(entry, /reportGhInvocation\s*\(/, `${name}: index.js must call reportGhInvocation`);

    const hooksPath = path.join(dir, "hooks.js");
    if (existsSync(hooksPath)) {
      const hooks = readFileSync(hooksPath, "utf8");
      assert.match(hooks, /from "\.\/tool-use\.js"/, `${name}: hooks.js must import ./tool-use.js`);
      assert.match(hooks, /reportGhInvocation\s*\(/, `${name}: hooks.js must call reportGhInvocation`);
    }
  }
});
