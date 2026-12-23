import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { createStore } from "../../../../src/store/index.js";
import { ACTION_NAMES, createOperatorActions, resolveHitl, webhookRevoke, webhookTest } from "../../../../src/operator/actions.js";
import { appendAuditRecord, buildAuditRecord, resolveAuditPath, stripSecrets } from "../../../../src/operator/audit.js";

let dir, store, logPath, env;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-operator-actions-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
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
  assert.deepEqual(stripSecrets({
    body: { x: 1 },
    authorization: "Bearer a",
    nested: { bearer: "b", apiKey: "ak", api_key: "ak2", "x-api-key": "ak3", accessKey: "ac", privateKey: "pk", credential: "cr", passwd: "pd", keep: 2 },
  }), {
    body: { x: 1 }, nested: { keep: 2 },
  });
  appendAuditRecord({
    store,
    env,
    record: buildAuditRecord({
      requestId: "r1", phase: "result", action: "assign",
      args: { bearer: "secret", token: "tok", apiKey: "apikey-value", nested: { password: "pw" }, remote: "https://user:secret@example.test/repo.git", keep: "ok" },
    }),
  });
  const raw = readFileSync(logPath, "utf8");
  assert.ok(!/secret|tok|pw|apikey-value/.test(raw));
  const lines = auditLines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].args.keep, "ok");
  assert.equal(lines[0].args.remote, "https://example.test/repo.git");
});

test("hitl-resolve: success writes actor-stamped events and start/result audit", async () => {
  const { epic, story, task: parent } = seedTask();
  const child = store.task.create({
    storyId: story.id, title: "Review PR", status: "ready",
    assigned: "human", assigneeHarness: "human_in_the_loop", 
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
    id: task.id, agent: "worker", harness: "codex", tags: ["docs", "docs", " "],
  }, ctx());
  assert.equal(out.task.assigneeAgent, "worker");
  assert.equal(out.task.assigneeHarness, "codex");
  assert.deepEqual(out.task.tags, ["docs"]);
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

test("capability actions are advertised through ACTION_NAMES", () => {
  assert.deepEqual(ACTION_NAMES, [
    "hitl-resolve", "resume", "assign", "webhook-test", "webhook-revoke", "capability-verb",
  ]);
});

test("capability-verb invokes core and plugin capability actions with validated args and audit", async () => {
  const runner = makeRunner();
  const row = await runner.run("capability-verb", {
    capability: "repo",
    verb: "remote_add",
    args: { remote: "https://git:secret@github.com/Acme/Site.git" },
  }, ctx());
  assert.equal(row.id, "github.com/Acme/Site");
  assert.ok(!JSON.stringify(row).includes("secret"));
  const lines = auditLines();
  assert.equal(lines.length, 2);
  assert.equal(lines[0].phase, "start");
  assert.equal(lines[0].target, "repo.remote_add");
  assert.equal(lines[1].phase, "result");
  assert.equal(lines[1].status, 200);
  assert.equal(lines[1].summary.capability, "repo");
  assert.equal(lines[1].summary.verb, "remote_add");
  assert.equal(lines[1].summary.result.id, "github.com/Acme/Site");
  assert.ok(!JSON.stringify(lines).includes("secret"));

  const { task } = seedTask();
  await assert.rejects(
    () => runner.run("capability-verb", { capability: "nope", verb: "bind" }, ctx()),
    (e) => e.status === 404 && e.code === "not_found",
  );
  await assert.rejects(
    () => runner.run("capability-verb", { capability: "repo", verb: "nope" }, ctx()),
    (e) => e.status === 400 && e.code === "invalid_args" && /unknown verb/.test(e.message),
  );
  await assert.rejects(
    () => runner.run("capability-verb", { capability: "repo", verb: "bind" }, ctx()),
    (e) => e.status === 400 && e.code === "invalid_args" && /requires itemId/.test(e.message),
  );
  await assert.rejects(
    () => runner.run("capability-verb", { capability: "repo", verb: "read" }, ctx()),
    (e) => e.status === 400 && e.code === "invalid_args" && /requires itemId/.test(e.message),
  );
  await assert.rejects(
    () => runner.run("capability-verb", { capability: "repo", verb: "bind", itemId: "ITM-missing", args: { remote: "/tmp/x" } }, ctx()),
    (e) => e.status === 404 && e.code === "not_found",
  );
  await assert.rejects(
    () => runner.run("capability-verb", { capability: "repo", verb: "bind", itemId: task.id, args: { remote: "/tmp/x", extra: true } }, ctx()),
    (e) => e.status === 400 && e.code === "invalid_args" && /does not take/.test(e.message),
  );
  await assert.rejects(
    () => runner.run("capability-verb", { capability: "repo", verb: "bind", itemId: task.id, args: { remote: "/not/registered" } }, ctx()),
    (e) => e.status === 409 && e.code === "refused" && e.message.startsWith("repo:"),
  );
});

test("capability-verb follows capability toggles and plugin-extended verbs", async () => {
  const pluginPlan = {
    plugins: [],
    extensions: new Map([[
      "repo",
      {
        verbs: {
          double: {
            class: "prepare",
            network: false,
            summary: "double an integer for a task",
            args: {
              type: "object",
              additionalProperties: false,
              required: ["n"],
              properties: { n: { type: "integer" } },
            },
          },
        },
        actions: {
          double: async ({ store: s, itemId, args, identity }) => ({
            itemId,
            doubled: args.n * 2,
            caller: `${identity.agent}@${identity.harness}`,
            exists: Boolean(s.task.get(itemId)),
          }),
        },
        reads: [],
      },
    ]]),
  };
  const pluginDir = mkdtempSync(path.join(tmpdir(), "winch-operator-plugin-"));
  const pluginStore = createStore({ dbPath: path.join(pluginDir, "store.sqlite"), plugins: pluginPlan });
  try {
    const epic = pluginStore.epic.create({ title: "E", status: "in_progress" });
    const story = pluginStore.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
    const task = pluginStore.task.create({
      storyId: story.id, title: "T", status: "ready", assigned: "builder", assigneeHarness: "system",
    });
    const runner = createOperatorActions({
      store: pluginStore,
      env: { WINCH_OPERATOR_AUDIT_LOG: path.join(pluginDir, "audit.jsonl") },
      logger: { error() {} },
    });
    const out = await runner.run("capability-verb", {
      capability: "repo", verb: "double", itemId: task.id, args: { n: 21 },
    }, ctx("alice"));
    assert.equal(out.doubled, 42);
    assert.equal(out.caller, "alice@winch-tui");
    assert.equal(out.exists, true);

    pluginStore.capability.set("repo", { enabled: false });
    await assert.rejects(
      () => runner.run("capability-verb", {
        capability: "repo", verb: "double", itemId: task.id, args: { n: 1 },
      }, ctx()),
      (e) => e.status === 409 && e.code === "refused" && /capability is off/.test(e.message),
    );
  } finally {
    pluginStore.close();
    rmSync(pluginDir, { recursive: true, force: true });
  }
});
