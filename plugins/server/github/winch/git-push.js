// git-push.js — token-authenticated HTTPS push. The token reaches git only
// through the child environment's ephemeral config (GIT_CONFIG_COUNT/KEY/VALUE),
// never argv, a URL, a config file, or an error string.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const PUSH_TIMEOUT_MS = 180_000;

export function authHeader(token) {
  return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}`;
}

export function redactTokenText(text, token) {
  let out = String(text ?? "");
  if (typeof token === "string" && token.length > 0) {
    out = out.split(token).join("[REDACTED]");
    const encoded = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
    out = out.split(encoded).join("[REDACTED]");
  }
  return out;
}

function gitSentence(err, token) {
  const raw = String(err?.stderr || err?.stdout || err?.message || err);
  const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);
  const picked = lines.find((line) => /^(fatal|error):/i.test(line))
    ?? lines.find((line) => /rejected|non-fast-forward|fetch first/i.test(line))
    ?? lines[0]
    ?? "git push failed";
  return redactTokenText(picked, token).slice(0, 300);
}

export function pushEnv(baseEnv = process.env, token) {
  const env = { ...baseEnv, GIT_TERMINAL_PROMPT: "0" };
  const existing = Number.isInteger(Number(env.GIT_CONFIG_COUNT)) && Number(env.GIT_CONFIG_COUNT) >= 0
    ? Number(env.GIT_CONFIG_COUNT)
    : 0;
  env.GIT_CONFIG_COUNT = String(existing + 1);
  env[`GIT_CONFIG_KEY_${existing}`] = "http.https://github.com/.extraHeader";
  env[`GIT_CONFIG_VALUE_${existing}`] = authHeader(token);
  return env;
}

function pushCommand({ worktree, branch, owner, repo }) {
  const url = `https://github.com/${owner}/${repo}.git`;
  return { url, args: ["-C", worktree, "push", url, `HEAD:refs/heads/${branch}`] };
}

function pushFailure(err, token) {
  const error = new Error(gitSentence(err, token));
  error.gitError = true;
  return error;
}

export async function pushWithToken({
  worktree,
  branch,
  owner,
  repo,
  token,
  env = process.env,
  execFileImpl = execFileAsync,
  timeoutMs = PUSH_TIMEOUT_MS,
} = {}) {
  const { url, args } = pushCommand({ worktree, branch, owner, repo });
  try {
    const result = await execFileImpl("git", args, {
      env: pushEnv(env, token),
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    return {
      stdout: redactTokenText(result?.stdout ?? "", token),
      stderr: redactTokenText(result?.stderr ?? "", token),
      url,
      args,
    };
  } catch (err) {
    throw pushFailure(err, token);
  }
}

export async function headSha({ worktree, env = process.env, execFileImpl = execFileAsync, timeoutMs = 30_000 } = {}) {
  try {
    const result = await execFileImpl("git", ["-C", worktree, "rev-parse", "HEAD"], {
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const sha = String(result?.stdout ?? "").trim();
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) throw new Error("git rev-parse returned no commit");
    return sha;
  } catch (err) {
    throw new Error(gitSentence(err, ""));
  }
}
