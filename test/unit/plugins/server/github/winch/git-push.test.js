import { test } from "node:test";
import assert from "node:assert/strict";
import {
  authHeader,
  headSha,
  pushEnv,
  pushWithToken,
  redactTokenText,
} from "../../../../../../plugins/server/github/winch/git-push.js";

const TOKEN = "gho_push_secret_token";

function capture() {
  const calls = [];
  const impl = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { stdout: "", stderr: "" };
  };
  impl.calls = calls;
  return impl;
}

test("authHeader is Basic x-access-token and never the raw token", () => {
  const header = authHeader(TOKEN);
  assert.match(header, /^Authorization: Basic [A-Za-z0-9+/=]+$/);
  assert.equal(header.includes(TOKEN), false);
  assert.equal(
    Buffer.from(header.split(" ").pop(), "base64").toString("utf8"),
    `x-access-token:${TOKEN}`,
  );
});

test("pushEnv appends one ephemeral config entry and disables prompts", () => {
  const base = { PATH: "/bin", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" };
  const env = pushEnv(base, TOKEN);
  assert.equal(base.GIT_CONFIG_COUNT, "2");
  assert.equal(env.GIT_CONFIG_COUNT, "3");
  assert.equal(env.GIT_CONFIG_KEY_2, "http.https://github.com/.extraHeader");
  assert.equal(env.GIT_CONFIG_VALUE_2, authHeader(TOKEN));
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_CONFIG_KEY_0, "a.b");
  assert.equal(JSON.stringify(env).includes(TOKEN), false);
});

test("pushWithToken runs git without token in argv or URL and surfaces env config", async () => {
  const exec = capture();
  const result = await pushWithToken({
    worktree: "/tmp/wt",
    branch: "winch/ITM-1",
    owner: "acme",
    repo: "site",
    token: TOKEN,
    env: { PATH: "/bin" },
    execFileImpl: exec,
    timeoutMs: 1234,
  });
  assert.equal(exec.calls.length, 1);
  const { cmd, args, opts } = exec.calls[0];
  assert.equal(cmd, "git");
  assert.deepEqual(args, [
    "-C", "/tmp/wt", "push",
    "https://github.com/acme/site.git",
    "HEAD:refs/heads/winch/ITM-1",
  ]);
  assert.equal(args.some((a) => a.includes(TOKEN)), false);
  assert.equal(args.some((a) => a.includes(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"))), false);
  assert.equal(opts.timeout, 1234);
  assert.equal(opts.env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraHeader");
  assert.equal(opts.env.GIT_CONFIG_VALUE_0, authHeader(TOKEN));
  assert.equal(result.url, "https://github.com/acme/site.git");
});

test("push errors pick the fatal line and redact raw and base64 token text", async () => {
  const encoded = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  const error = Object.assign(new Error("failed"), {
    stderr: `warning: something\nfatal: unable to access with ${TOKEN} and ${encoded}\nmore`,
  });
  const exec = async () => { throw error; };
  await assert.rejects(
    () => pushWithToken({ worktree: "/w", branch: "b", owner: "o", repo: "r", token: TOKEN, execFileImpl: exec }),
    (err) => {
      assert.match(err.message, /^fatal: unable to access/);
      assert.equal(err.message.includes(TOKEN), false);
      assert.equal(err.message.includes(encoded), false);
      assert.match(err.message, /\[REDACTED\]/);
      assert.equal(err.gitError, true);
      return true;
    },
  );
});

test("redactTokenText handles empty and missing input", () => {
  assert.equal(redactTokenText("abc tok", "tok"), "abc [REDACTED]");
  assert.equal(redactTokenText("plain", ""), "plain");
  assert.equal(redactTokenText(null, "x"), "");
});

test("headSha returns the commit and rejects malformed or redacted failures", async () => {
  const exec = capture();
  exec.calls.push = () => {};
  const okImpl = async () => ({ stdout: "0123456789abcdef0123456789abcdef01234567\n", stderr: "" });
  assert.equal(
    await headSha({ worktree: "/w", execFileImpl: okImpl }),
    "0123456789abcdef0123456789abcdef01234567",
  );
  const bad = async () => ({ stdout: "not-a-sha\n", stderr: "" });
  await assert.rejects(() => headSha({ worktree: "/w", execFileImpl: bad }), /no commit|not-a-sha|git push failed/);
  const fail = async () => { throw Object.assign(new Error("x"), { stderr: "fatal: bad revision tok" }); };
  await assert.rejects(
    () => headSha({ worktree: "/w", env: { GIT_CONFIG_VALUE_0: authHeader("tok") }, execFileImpl: fail }),
    /fatal: bad revision tok/,
  );
});
