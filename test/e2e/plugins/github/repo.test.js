import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  API,
  HOST,
  callTool,
  git,
  jsonCall,
  readLog,
  seedTask,
  seedToken,
  setup,
  startMcp,
  withStore,
  writeScript,
} from "./_harness.js";

function writeInsteadOfGitconfig(dir, remoteBare) {
  const gitconfig = path.join(dir, "gitconfig");
  writeFileSync(gitconfig, [
    "[user]",
    "  name = winch-e2e",
    "  email = winch@e2e.invalid",
    `[url "${pathToFileURL(remoteBare).href}"]`,
    "  insteadOf = https://github.com/acme/site.git",
    "",
  ].join("\n"));
  return gitconfig;
}

function seedFixture(t, dir) {
  const originWork = path.join(dir, "origin-work");
  mkdirSync(originWork, { recursive: true });
  git(["init", "-q", "-b", "main"], { cwd: originWork });
  writeFileSync(path.join(originWork, "README.md"), "# fixture\n");
  git(["add", "README.md"], { cwd: originWork });
  git(["commit", "-qm", "init"], { cwd: originWork });
  const remoteBare = path.join(dir, "remote.git");
  git(["clone", "-q", "--bare", originWork, remoteBare]);
  const gitconfig = writeInsteadOfGitconfig(dir, remoteBare);
  const fakeBin = path.join(dir, "bin");
  mkdirSync(fakeBin, { recursive: true });
  const ghLog = path.join(dir, "gh.log");
  writeFileSync(path.join(fakeBin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${ghLog}"\nexit 1\n`, { mode: 0o755 });
  const pathWithFakeGh = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
  return { remoteBare, gitconfig, ghLog, pathWithFakeGh };
}

async function seedPushStore(home, dbPath) {
  let taskId;
  let epicId;
  await withStore(home, dbPath, (store) => {
    const { epic, task } = seedTask(store);
    taskId = task.id;
    epicId = epic.id;
    seedToken(store, { token: "gho_push_token", refreshToken: null, tokenExpiresAt: Date.now() + 8 * 60 * 60_000 });
  });
  return { taskId, epicId };
}

function createRepoStubRules(branch) {
  return [
    {
      method: "POST",
      url: `${API}/user/repos`,
      status: 201,
      body: {
        name: "site",
        full_name: "acme/site",
        owner: { login: "acme" },
        default_branch: "main",
        private: true,
        html_url: "https://github.com/acme/site",
      },
    },
    {
      method: "GET",
      urlStartsWith: `${API}/repos/acme/site/git/ref/heads/winch/`,
      status: 200,
      body: { ref: `refs/heads/${branch}`, object: { sha: "stub" } },
    },
  ];
}

function prOpenStubRules(branch) {
  return [
    {
      method: "GET",
      urlStartsWith: `${API}/repos/acme/site/pulls?state=open`,
      status: 200,
      body: [],
    },
    {
      method: "POST",
      url: `${API}/repos/acme/site/pulls`,
      status: 201,
      echoRequest: true,
      body: {
        number: 7,
        html_url: "https://github.com/acme/site/pull/7",
        state: "open",
        updated_at: "2026-12-17T00:00:00Z",
        merged_at: null,
        closed_at: null,
        head: { ref: branch },
        base: { ref: "main" },
        title: "placeholder",
        body: "placeholder",
      },
    },
  ];
}

function mergedPullStubRules(branch) {
  return [
    {
      method: "GET",
      urlStartsWith: `${API}/repos/acme/site/pulls?state=closed`,
      status: 200,
      body: [{
        number: 7,
        html_url: "https://github.com/acme/site/pull/7",
        title: "test: winch GitHub plugin e2e PR",
        body: "Live e2e validation of winch GitHub plugin push and pr_open verbs.",
        state: "closed",
        head: { ref: branch },
        base: { ref: "main" },
        updated_at: "2026-12-17T00:05:00Z",
        merged_at: "2026-12-17T00:05:00Z",
        closed_at: "2026-12-17T00:05:00Z",
      }],
    },
  ];
}

function repoMcpScript(dir, branch) {
  return writeScript(dir, [...createRepoStubRules(branch), ...prOpenStubRules(branch), ...mergedPullStubRules(branch)]);
}

function callPrepare(mcp, verb, taskId, args, session) {
  return callTool(mcp.client, "backlog_capability_prepare", {
    capability: "repo",
    verb,
    itemId: taskId,
    args,
  }, { session });
}

function startRepoMcp(t, { home, dbPath, stub, gitconfig, pathWithFakeGh }) {
  return startMcp(t, {
    home,
    dbPath,
    stub,
    overrides: {
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_SYSTEM: "/dev/null",
      PATH: pathWithFakeGh,
    },
  });
}

async function createRepoAndCommitFixture(mcp, taskId, { pathWithFakeGh, home, gitconfig }) {
  const branch = `winch/${taskId}`;
  const created = jsonCall(await callPrepare(mcp, "create", taskId, {
    name: "site", description: "Winch GitHub plugin e2e repository.",
  }, "ses-create"), "create");
  assertCreated(created, branch);
  const headSha = commitWorktreeFixture({ worktree: created.path, pathWithFakeGh, home, gitconfig });
  return { created, branch, headSha };
}

function assertCreated(created, branch) {
  assert.equal(created.created, true);
  assert.equal(created.host, HOST);
  assert.equal(created.owner, "acme");
  assert.equal(created.repo, "site");
  assert.equal(created.key, "github.com/acme/site");
  assert.equal(created.url, "https://github.com/acme/site");
  assert.equal(created.private, true);
  assert.equal(created.branch, branch);
  assert.equal(created.base, "main");
  assert.equal(created.state, "ready", `create failed: ${created.error}`);
  assert.equal(created.checkedOut, true);
  assert.equal(created.error, null);
  assert.ok(existsSync(created.path), "create checks out a real worktree");
}

function commitWorktreeFixture({ worktree, pathWithFakeGh, home, gitconfig }) {
  writeFileSync(path.join(worktree, "E2E.md"), "Winch GitHub plugin e2e push fixture.\n");
  const worktreeGitEnv = {
    PATH: pathWithFakeGh, HOME: home, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "winch-e2e", GIT_AUTHOR_EMAIL: "winch@e2e.invalid",
    GIT_COMMITTER_NAME: "winch-e2e", GIT_COMMITTER_EMAIL: "winch@e2e.invalid",
  };
  git(["add", "E2E.md"], { cwd: worktree, env: worktreeGitEnv });
  git(["commit", "-qm", "test: add winch github plugin e2e fixture"], { cwd: worktree, env: worktreeGitEnv });
  return git(["rev-parse", "HEAD"], { cwd: worktree, env: worktreeGitEnv });
}

function assertPushed(pushed, branch, headSha, remoteBare) {
  assert.equal(pushed.pushed, true);
  assert.equal(pushed.branch, branch);
  assert.equal(pushed.headSha, headSha);
  assert.equal(git(["--git-dir", remoteBare, "rev-parse", `refs/heads/${branch}`]), headSha);
  assert.match(git(["--git-dir", remoteBare, "show", `${branch}:E2E.md`]), /Winch GitHub plugin e2e push fixture/);
}

function assertOpened(opened) {
  assert.equal(opened.created, true);
  assert.equal(opened.number, 7);
  assert.equal(opened.title, "test: winch GitHub plugin e2e PR");
  assert.equal(opened.state, "OPEN");
}

async function assertStoredPullRequest(home, dbPath, taskId, epicId) {
  let childIdBeforePr;
  await withStore(home, dbPath, (store) => {
    const repoRow = store.repo.get(taskId);
    assert.equal(repoRow.repo_id, "github.com/acme/site");
    assert.equal(repoRow.state, "ready");
    const prRow = store.db.prepare("SELECT * FROM github_pull_requests WHERE number=7").get();
    assert.equal(prRow.task_id, taskId);
    assert.equal(prRow.epic_id, epicId);
    const artifact = store.artifact.listFor(taskId).find((a) => a.kind === "pr");
    assert.equal(artifact.uri, "https://github.com/acme/site/pull/7");
    const child = store.dep.listOutgoing(taskId)
      .map((edge) => store.task.get(edge.to_id))
      .find((task) => task?.assignee_agent === "human");
    assert.ok(child);
    childIdBeforePr = child.id;
  });
  return childIdBeforePr;
}

function assertSynced(synced, taskId, childIdBeforePr) {
  assert.equal(synced.scanned, 1);
  assert.equal(synced.outcomes.merged, 1);
  assert.equal(synced.outcomes.hitlClosed, 1);
  assert.ok(synced.outcomes.doneTasks.includes(taskId));
  assert.ok(synced.outcomes.doneTasks.includes(childIdBeforePr));
}

async function assertMergedState(home, dbPath, taskId, childIdBeforePr) {
  await withStore(home, dbPath, (store) => {
    assert.equal(store.task.get(taskId).status, "done");
    assert.equal(store.task.get(childIdBeforePr).status, "done");
    assert.equal(store.db.prepare("SELECT state FROM github_pull_requests WHERE number=7").get().state, "MERGED");
  });
}

function assertFetchLog(log, { ghLog }) {
  const createRepo = log.find((entry) => entry.method === "POST" && entry.url === `${API}/user/repos`);
  assert.ok(createRepo);
  assert.equal(createRepo.headers.authorization, "Bearer gho_push_token");
  assert.deepEqual(createRepo.body, {
    name: "site",
    private: true,
    auto_init: true,
    description: "Winch GitHub plugin e2e repository.",
  });
  const createPr = log.find((entry) => entry.method === "POST" && entry.url === `${API}/repos/acme/site/pulls`);
  assert.ok(createPr);
  assert.equal(createPr.headers.authorization, "Bearer gho_push_token");
  assert.equal(createPr.body.title, "test: winch GitHub plugin e2e PR");
  assert.equal(createPr.body.body, "Live e2e validation of winch GitHub plugin push and pr_open verbs.");
  assert.doesNotMatch(createPr.body.body, /Backlog(?:-Task)?:/i);
  const syncCall = log.find((entry) => entry.method === "GET" && entry.url.includes("state=closed"));
  assert.ok(syncCall);
  assert.equal(syncCall.headers.authorization, "Bearer gho_push_token");
  assert.equal(existsSync(ghLog), false, "gh must never be invoked");
}

test("repo create, push, pr_open, and merged sync work through MCP without gh", async (t) => {
  const { dir, home, dbPath } = setup(t);
  const { remoteBare, gitconfig, ghLog, pathWithFakeGh } = seedFixture(t, dir);
  const { taskId, epicId } = await seedPushStore(home, dbPath);

  const stub = repoMcpScript(dir, `winch/${taskId}`);
  const mcp = await startRepoMcp(t, { home, dbPath, stub, gitconfig, pathWithFakeGh });

  const { created, branch, headSha } = await createRepoAndCommitFixture(mcp, taskId, { pathWithFakeGh, home, gitconfig });

  const pushed = jsonCall(await callPrepare(mcp, "push", taskId, {}, "ses-push"), "push");
  assertPushed(pushed, branch, headSha, remoteBare);

  const opened = jsonCall(await callPrepare(mcp, "pr_open", taskId, {
    title: "test: winch GitHub plugin e2e PR",
    body: "Live e2e validation of winch GitHub plugin push and pr_open verbs.",
  }, "ses-push"), "pr_open");
  assertOpened(opened);

  const childIdBeforePr = await assertStoredPullRequest(home, dbPath, taskId, epicId);

  const synced = jsonCall(await callPrepare(mcp, "sync", taskId, {}, "ses-push"), "sync");
  assertSynced(synced, taskId, childIdBeforePr);
  await mcp.stop();

  await assertMergedState(home, dbPath, taskId, childIdBeforePr);
  assertFetchLog(readLog(stub.log), { ghLog });
});
