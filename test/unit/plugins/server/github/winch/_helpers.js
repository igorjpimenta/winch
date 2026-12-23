import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadPlugins } from "../../../../../../src/plugins/loader.js";
import { createStore } from "../../../../../../src/store/index.js";
import { VERSION as PLUGIN_VERSION } from "../../../../../../plugins/server/github/winch/version.js";

export { PLUGIN_VERSION };
export const TOKEN_KEY = "1111111111111111111111111111111111111111111111111111111111111111";
export const CUSTODY_OFF = { WINCH_GITHUB_CUSTODY: "off" };
export const PLUGIN_DIR = path.resolve(import.meta.dirname, "../../../../../../plugins/server/github/winch");
export const REPO_ROOT = path.resolve(import.meta.dirname, "../../../../../..");

export function withEnv(t, patch = {}) {
  const merged = { WINCH_GITHUB_CUSTODY: "off", ...patch };
  const previous = new Map();
  for (const [key, value] of Object.entries(merged)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

export function tempDir(t, prefix = "winch-gh-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function makePluginStore(t) {
  // One hook here: after() runs in registration order, and on Windows an
  // open store.sqlite EBUSYs the unlink — so close, then rm.
  const root = mkdtempSync(path.join(tmpdir(), "winch-gh-store-"));
  const home = path.join(root, "home");
  const modules = path.join(home, ".winch", "node_modules", "@igorjpimenta");
  mkdirSync(modules, { recursive: true });
  symlinkSync(PLUGIN_DIR, path.join(modules, "winch-github"), "dir");
  symlinkSync(REPO_ROOT, path.join(modules, "winch"), "dir");
  writeFileSync(
    path.join(home, ".winch", "plugins.json"),
    JSON.stringify({ plugins: { "@igorjpimenta/winch-github": PLUGIN_VERSION } }),
  );
  const plan = await loadPlugins({ home });
  const dbPath = path.join(root, "store.sqlite");
  const store = createStore({ dbPath, plugins: plan });
  // Windows refuses to unlink an open file (EBUSY): close, then rm.
  t.after(() => {
    try { store.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, home, plan, store, dbPath };
}

export function seedTask(store, { status = "in_progress", assigned = "builder", assigneeHarness = "system" } = {}) {
  const epic = store.epic.create({ title: "Epic", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "Story", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id,
    title: "Task",
    status,
    ...(assigned ? { assigned, assigneeHarness } : {}),
  });
  return { epic, story, task };
}

export function bindGithubTask(store, task, { owner = "acme", repo = "site", branch = null } = {}) {
  const row = store.repo.bind({
    itemId: task.id,
    remote: `https://github.com/${owner}/${repo}.git`,
    base: "main",
    ...(branch ? { branch } : {}),
  });
  const pathDir = row.path;
  const fs = { mkdirSync };
  // The action handlers only need a worktree-shaped .git path; real git
  // transport tests live in git-push.test.js.
  fs.mkdirSync && mkdirSync(path.join(pathDir, ".git"), { recursive: true });
  store.db.prepare("UPDATE repo_checkouts SET state='ready', error=NULL WHERE id=?").run(row.id);
  return store.repo.get(task.id);
}

export function runScript(steps) {
  let call = 0;
  return async (invocation) => {
    const step = steps[Math.min(call, steps.length - 1)];
    call++;
    const result = typeof step === "function" ? await step(invocation) : step;
    return { code: 0, stdout: "", stderr: "", ...result };
  };
}

export function response(status, body = null, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const text = body === null ? "" : (typeof body === "string" ? body : JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: h,
    async text() { return text; },
  };
}

export function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    return handler({ url: String(url), opts, call: calls.length });
  };
  impl.calls = calls;
  return impl;
}

export function samplePr(overrides = {}) {
  return {
    number: 42,
    html_url: "https://github.com/acme/site/pull/42",
    state: "open",
    title: "Task",
    body: "PR body prose",
    head: { ref: "winch/TASK-1" },
    base: { ref: "main" },
    updated_at: "2026-12-16T12:00:00Z",
    merged_at: null,
    closed_at: null,
    ...overrides,
  };
}
