import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { createStore } from "../../../../src/store/index.js";
import { createOperatorActions, resolveHitl, validateRepoPath, webhookRevoke, webhookTest } from "../../../../src/operator/actions.js";
import { appendAuditRecord, buildAuditRecord, resolveAuditPath, stripSecrets } from "../../../../src/operator/audit.js";
import { defaultAsyncExec } from "../../../../src/merges.js";

let dir, store, repoDir, logPath, env;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-operator-actions-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  repoDir = path.join(dir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  logPath = path.join(dir, "operator-audit.jsonl");
  env = { WINCH_OPERATOR_AUDIT_LOG: logPath };
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function auditLines() {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function ctx(agent = "operator", session = "ses_test_1", requestId = "req-test-1") {
  return { actor: `winch-tui:${agent}`, agent, session, requestId };
}

function seedTask(extra = {}) {
  const epic = store.epic.create({ title: "Epic", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "Story", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "Task", status: "ready", assigned: "builder", assigneeHarness: "system", ...extra,
  });
  return { epic, story, task };
}

function makeRunner(opts = {}) {
  return createOperatorActions({ store, env, logger: { error() {} }, ...opts });
}

test("audit: path beside DB and env override, secret keys stripped", () => {
  assert.equal(resolveAuditPath(store, {}), path.join(dir, "operator-audit.jsonl"));
  assert.equal(resolveAuditPath(store, { WINCH_OPERATOR_AUDIT_LOG: "/tmp/x.jsonl" }), "/tmp/x.jsonl");
  assert.deepEqual(stripSecrets({ body: { x: 1 }, authorization: "Bearer a", nested: { bearer: "b", keep: 2 } }), {
    body: { x: 1 }, nested: { keep: 2 },
  });
  appendAuditRecord({
    store,
    env,
    record: buildAuditRecord({
      requestId: "r1", phase: "result", action: "assign",
      args: { bearer: "secret", token: "tok", nested: { password: "pw" }, keep: "ok" },
    }),
  });
  const raw = readFileSync(logPath, "utf8");
  assert.ok(!/secret|tok|pw/.test(raw));
  const lines = auditLines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].args.keep, "ok");
});

test("hitl-resolve: success writes actor-stamped events and start/result audit", async () => {
  const { epic, story, task: parent } = seedTask();
  const child = store.task.create({
    storyId: story.id, title: "Review PR", status: "ready",
    assigned: "human", assigneeHarness: "human_in_the_loop", capabilities: ["review"],
  });
  store.dep.addRaw({ fromId: parent.id, toId: child.id });
  const runner = makeRunner();
  const out = await runner.run("hitl-resolve", { taskId: child.id, note: "looks good" }, ctx());
  assert.equal(out.task.status, "done");
  assert.deepEqual(out.doneTasks, [child.id, parent.id]);
  const updated = store.task.get(child.id);
  assert.equal(store.task.get(parent.id).status, "done");
  assert.equal(updated.status, "done");
  assert.equal(updated.result_summary, "looks good");
  const ev = store.db.prepare("SELECT * FROM item_events WHERE item_id=? ORDER BY id DESC LIMIT 1").get(child.id);
  assert.equal(ev.actor, "winch-tui:operator");
  assert.equal(ev.note, "hitl resolved: looks good");
  assert.ok(epic && story);
  const lines = auditLines();
  assert.equal(lines.length, 2);
  assert.equal(lines[0].phase, "start");
  assert.equal(lines[1].phase, "result");
  assert.equal(lines[0].requestId, lines[1].requestId);
  assert.equal(lines[1].status, 200);
  assert.equal(lines[1].code, "ok");
  assert.deepEqual(lines[1].summary.doneTasks, [child.id, parent.id]);
});

test("hitl-resolve: refuses non-HITL, terminal and missing; validation failure logs one result line", async () => {
  const { task } = seedTask();
  const runner = makeRunner();
  await assert.rejects(() => runner.run("hitl-resolve", { taskId: task.id }, ctx()), (e) => e.status === 409 && e.code === "refused");
  await assert.rejects(() => runner.run("hitl-resolve", { taskId: "ITM-missing" }, ctx()), (e) => e.status === 404 && e.code === "not_found");
  await assert.rejects(() => runner.run("hitl-resolve", { taskId: "" }, ctx()), (e) => e.status === 400 && e.code === "invalid_args");
  const lines = auditLines();
  assert.equal(lines.length, 3);
  assert.ok(lines.every((l) => l.phase === "result"));
});

test("resume: actor comes from context, body actor ignored, non-blocked refused", async () => {
  const { task } = seedTask();
  store.task.openGate({ id: task.id, gateType: "review", reason: "check", actor: "builder" });
  assert.equal(store.task.get(task.id).status, "blocked");
  const runner = makeRunner();
  const out = await runner.run("resume", { taskId: task.id, actor: "spoof" }, ctx("alice"));
  assert.equal(out.task.status, "ready");
  const ev = store.db.prepare("SELECT * FROM item_events WHERE item_id=? ORDER BY id DESC LIMIT 1").get(task.id);
  assert.equal(ev.actor, "winch-tui:alice");
  assert.notEqual(ev.actor, "spoof");
  await assert.rejects(() => runner.run("resume", { taskId: task.id }, ctx()), (e) => e.status === 409 && e.code === "refused");
});

test("assign: success, unassign ready→backlog, human mapping, warnings and refusals", async () => {
  const { task } = seedTask();
  const runner = makeRunner();
  const out = await runner.run("assign", {
    id: task.id, agent: "worker", harness: "codex", capabilities: ["docs", "docs", " "],
  }, ctx());
  assert.equal(out.task.assigneeAgent, "worker");
  assert.equal(out.task.assigneeHarness, "codex");
  assert.deepEqual(out.task.capabilities, ["docs"]);
  assert.equal(out.warning?.code, "no_route");

  const unassigned = await runner.run("assign", { id: task.id, agent: "" }, ctx());
  assert.equal(unassigned.task.assigneeAgent, null);
  assert.equal(unassigned.task.status, "backlog");

  const human = await runner.run("assign", { id: task.id, agent: "human", harness: "ignored" }, ctx());
  assert.equal(human.task.assigneeAgent, "human");
  assert.equal(human.task.assigneeHarness, "human_in_the_loop");
  assert.equal(human.warning, null);

  await assert.rejects(() => runner.run("assign", { id: task.id, agent: "worker" }, ctx()), (e) => e.status === 400 && e.code === "invalid_args");
  await assert.rejects(() => runner.run("assign", { id: "ITM-missing", agent: null }, ctx()), (e) => e.status === 404);
  const story = store.story.create({ epicId: store.epic.create({ title: "E2" }).id, title: "S2" });
  await assert.rejects(() => runner.run("assign", { id: story.id, agent: "worker", harness: "codex" }, ctx()), (e) => e.status === 409 && e.code === "refused");
});

test("assign: in-progress reassign refused", async () => {
  const { task } = seedTask();
  store.task.claim({ id: task.id, agentId: "builder", harness: "system", session: "s1" });
  assert.equal(store.task.get(task.id).status, "in_progress");
  const runner = makeRunner();
  await assert.rejects(() => runner.run("assign", { id: task.id, agent: "other", harness: "codex" }, ctx()), (e) => e.status === 409 && e.code === "refused");
});

test("webhook test/revoke: results without bearer, failing target ok:false, missing refused, audit included", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
      res.statusCode = 200;
      res.end("ok");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/wake`;
  try {
    store.webhook.upsert({
      topic: "dispatch", id: "e1", harness: "system", executorId: "e1",
      url, bearer: "super-secret-webhook", managed: false,
    });
    const runner = makeRunner();
    const out = await runner.run("webhook-test", { topic: "dispatch", id: "e1" }, ctx());
    assert.equal(out.ok, true);
    assert.equal(out.allOk, true);
    assert.equal(out.results.length, 1);
    assert.equal(out.results[0].ok, true);
    assert.equal(out.results[0].status, 200);
    assert.equal(seen[0].auth, "Bearer super-secret-webhook");
    assert.equal(seen[0].body.type, "ping");
    assert.ok(!JSON.stringify(out).includes("super-secret-webhook"));
    assert.ok(!JSON.stringify(auditLines()).includes("super-secret-webhook"));

    const bad = await runner.run("webhook-test", { topic: "dispatch" }, ctx());
    assert.equal(bad.allOk, true);
    store.webhook.upsert({
      topic: "dispatch", id: "e-down", harness: "system", executorId: "e-down",
      url: "http://127.0.0.1:1/unreachable", bearer: "another-secret", managed: false,
    });
    const failed = await runner.run("webhook-test", { topic: "dispatch" }, ctx());
    assert.equal(failed.allOk, false);
    assert.ok(failed.results.some((r) => r.ok === false && r.status === 0));
    assert.ok(!JSON.stringify(failed).includes("another-secret"));

    await assert.rejects(() => runner.run("webhook-test", { topic: "dispatch", id: "missing" }, ctx()), (e) => e.status === 409 && e.code === "refused");
    await assert.rejects(() => runner.run("webhook-revoke", { id: "missing" }, ctx()), (e) => e.status === 409 && e.code === "refused");
    const revoked = await runner.run("webhook-revoke", { id: "e1" }, ctx());
    assert.equal(revoked.revoked, "dispatch/e1");
    assert.equal(store.webhook.get({ topic: "dispatch", id: "e1" }), null);
    assert.ok(auditLines().filter((l) => l.action === "webhook-test" || l.action === "webhook-revoke").length >= 8);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("helpers: webhookTest and webhookRevoke direct APIs", async () => {
  await assert.rejects(() => webhookTest(store, { topic: "dispatch", id: "none" }), (e) => e.code === "refused");
  assert.throws(() => webhookRevoke(store, { id: "" }), (e) => e.code === "invalid_args");
  assert.throws(() => webhookRevoke(store, { topic: "dispatch", id: "none" }), (e) => e.code === "refused");
  assert.throws(() => resolveHitl(store, { taskId: "none" }), (e) => e.status === 404 && e.code === "not_found");
});

test("repoPath validation: relative, missing, non-repo rejected; worktree root accepted", async () => {
  assert.equal(await validateRepoPath(repoDir), realpathSync(repoDir));
  await assert.rejects(() => validateRepoPath("relative/path"), (e) => e.status === 400 && e.code === "invalid_repo_path");
  await assert.rejects(() => validateRepoPath(""), (e) => e.status === 400 && e.code === "invalid_repo_path");
  await assert.rejects(() => validateRepoPath(path.join(dir, "nope")), (e) => e.status === 400 && e.code === "invalid_repo_path");
  const plain = path.join(dir, "plain");
  mkdirSync(plain);
  await assert.rejects(() => validateRepoPath(plain), (e) => e.status === 400 && e.code === "invalid_repo_path");
});

test("merge-detect dry-run reports without writing; apply mutates and returns summary", async () => {
  const { epic, task } = seedTask();
  const prs = [{ number: 7, state: "MERGED", title: "feat", body: `Backlog: ${epic.id}\nBacklog-Task: ${task.id}` }];
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    if (cmd === "git" && args[0] === "rev-parse") return defaultAsyncExec(cmd, args, opts);
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return JSON.stringify(prs);
    return "";
  };
  const runner = makeRunner({ exec });
  const before = store.event.lastEventId();
  const dry = await runner.run("merge-detect", { repoPath: repoDir, dryRun: true }, ctx());
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.doneTasks, [task.id]);
  assert.equal(store.task.get(task.id).status, "ready");
  assert.equal(store.event.lastEventId(), before);
  assert.ok(calls.some((c) => c[0] === "gh"));
  const lines = auditLines();
  assert.equal(lines.filter((l) => l.phase === "start").length, 1);
  assert.equal(lines.filter((l) => l.phase === "result").length, 1);

  const applied = await runner.run("merge-detect", { repoPath: repoDir }, ctx("op", "s", "req-2"));
  assert.equal(applied.dryRun, false);
  assert.equal(store.task.get(task.id).status, "done");
  assert.ok(store.event.lastEventId() > before);
});

test("merge-detect/release-epic repo lock contention returns action_in_progress", async () => {
  const { epic } = seedTask();
  let release;
  const gate = new Promise((r) => { release = r; });
  let entered;
  const started = new Promise((r) => { entered = r; });
  const exec = async (cmd, args, opts) => {
    if (cmd === "git" && args[0] === "rev-parse") return defaultAsyncExec(cmd, args, opts);
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list") {
      entered();
      await gate;
      return "[]";
    }
    return "";
  };
  const runner = makeRunner({ exec });
  const first = runner.run("merge-detect", { repoPath: repoDir, dryRun: true }, ctx("op", "s", "req-1"));
  await started;
  await assert.rejects(
    () => runner.run("merge-detect", { repoPath: repoDir, dryRun: true }, ctx("op", "s", "req-2")),
    (e) => e.status === 409 && e.code === "action_in_progress" && e.extra.currentAction === "merge-detect",
  );
  await assert.rejects(
    () => runner.run("release-epic", { repoPath: repoDir, epicId: epic.id }, ctx("op", "s", "req-3")),
    (e) => e.status === 409 && e.code === "action_in_progress",
  );
  release();
  await first;
  // lock released after first completes
  const again = await runner.run("merge-detect", { repoPath: repoDir, dryRun: true }, ctx("op", "s", "req-4"));
  assert.equal(again.dryRun, true);
});

test("release-epic: validates repo/epic, returns PR URL, maps external failures to 502", async () => {
  const { epic } = seedTask();
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    if (cmd === "git" && args[0] === "rev-parse") return defaultAsyncExec(cmd, args, opts);
    if (cmd === "gh") return "https://example/pr/9\n";
    return "";
  };
  const runner = makeRunner({ exec });
  await assert.rejects(() => runner.run("release-epic", { repoPath: "relative", epicId: epic.id }, ctx()), (e) => e.code === "invalid_repo_path");
  await assert.rejects(() => runner.run("release-epic", { repoPath: repoDir, epicId: "ITM-missing" }, ctx()), (e) => e.status === 404 && e.code === "not_found");
  await assert.rejects(() => runner.run("release-epic", { repoPath: repoDir }, ctx()), (e) => e.status === 400 && e.code === "invalid_args");
  const out = await runner.run("release-epic", { repoPath: repoDir, epicId: epic.id, version: "v1.0.0", base: "main" }, ctx());
  assert.equal(out.prUrl, "https://example/pr/9");
  assert.match(out.branch, /^release\//);
  assert.ok(calls.some((c) => c[0] === "gh" && c[1] === "pr"));

  const failing = makeRunner({ exec: async (cmd, args, opts) => {
    if (cmd === "git" && args[0] === "rev-parse") return defaultAsyncExec(cmd, args, opts);
    throw new Error("gh exploded");
  }});
  await assert.rejects(
    () => failing.run("release-epic", { repoPath: repoDir, epicId: epic.id }, ctx()),
    (e) => e.status === 502 && e.code === "external_tool_failed",
  );

  const badGh = makeRunner({ exec: async (cmd, args, opts) => {
    if (cmd === "git" && args[0] === "rev-parse") return defaultAsyncExec(cmd, args, opts);
    if (cmd === "gh") throw new Error("gh failed");
    return "";
  }});
  await assert.rejects(
    () => badGh.run("merge-detect", { repoPath: repoDir }, ctx()),
    (e) => e.status === 502 && e.code === "external_tool_failed",
  );
});

test("audit start failure is fail-closed and returns 503 without mutating", async () => {
  const { story } = seedTask();
  const child = store.task.create({
    storyId: story.id, title: "Review", status: "ready",
    assigned: "human", assigneeHarness: "human_in_the_loop",
  });
  const badPath = path.join(dir, "audit-is-a-directory");
  mkdirSync(badPath);
  const runner = createOperatorActions({
    store, env: { WINCH_OPERATOR_AUDIT_LOG: badPath }, logger: { error() {} },
  });
  await assert.rejects(
    () => runner.run("hitl-resolve", { taskId: child.id }, ctx()),
    (e) => e.status === 503 && e.code === "audit_unavailable",
  );
  assert.equal(store.task.get(child.id).status, "ready");
});

test("audit result failure after mutation returns 500 with outcome and keeps start line", async () => {
  const { task } = seedTask();
  const orig = store.task.assign;
  store.task.assign = (...args) => {
    const out = orig.apply(store.task, args);
    rmSync(logPath, { force: true });
    mkdirSync(logPath);
    return out;
  };
  const runner = makeRunner();
  await assert.rejects(
    () => runner.run("assign", { id: task.id, agent: "new", harness: "codex" }, ctx()),
    (e) => e.status === 500 && e.code === "internal_error" && e.extra.outcome?.task?.assigneeAgent === "new",
  );
  assert.equal(store.task.get(task.id).assignee_agent, "new");
  assert.ok(existsSync(logPath));
});
