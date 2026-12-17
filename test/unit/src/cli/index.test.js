// cli/index.test.js — serve --mcp stdio takes no identity flags: the harness is
// env-only and agent/session arrive per call via the companion plugin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import path from "node:path";
import { rmSync } from "node:fs";
import { createStore } from "../../../../src/store/index.js";
import { tempDb } from "../store/_helpers.js";

const root = path.join(import.meta.dirname, "..", "..", "..", "..");
const execFileAsync = promisify(execFile);

// The login session exports WINCH_* to the adapters (launchd user domain);
// these tests assert CLI defaults, so children must not inherit them.
function baseEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("WINCH_")) delete env[key];
  return env;
}

function run(...args) {
  return spawnSync(process.execPath, [path.join(root, "bin/winch.js"), ...args], {
    encoding: "utf8",
    env: baseEnv(),
  });
}

function runDb(dbPath, ...args) {
  return spawnSync(process.execPath, [path.join(root, "bin/winch.js"), ...args], {
    encoding: "utf8",
    env: { ...baseEnv(), WINCH_DB: dbPath },
  });
}

function runDbWithEnv(dbPath, env, ...args) {
  return spawnSync(process.execPath, [path.join(root, "bin/winch.js"), ...args], {
    encoding: "utf8",
    env: { ...baseEnv(), WINCH_DB: dbPath, ...env },
  });
}

function runDbAsync(dbPath, ...args) {
  return execFileAsync(process.execPath, [path.join(root, "bin/winch.js"), ...args], {
    encoding: "utf8",
    env: { ...baseEnv(), WINCH_DB: dbPath },
  });
}

test("serve rejects unknown flags with the usage line", () => {
  const r = run("serve", "--mcp", "stdio", "--harness", "test");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: winch serve/);
});

test("serve --mcp rejects unknown transports", () => {
  const r = run("serve", "--mcp", "sse");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /must be stdio or http/);
});

test("serve requires a mode", () => {
  const r = run("serve");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: winch serve/);
});

test("removed mcp command is unknown", () => {
  const r = run("mcp", "--harness", "test");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command/);
});

test("webhook list/revoke round-trips an endpoint, secrets masked", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { createStore } = await import("../../../../src/store/index.js");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    const store = createStore({ dbPath: db });
    store.webhook.upsert({ topic: "dispatch", id: "exec-1", harness: "openclaw", executorId: "exec-1", url: "http://gw/wake", bearer: "s3cret" });
    store.close();

    let r = runDb(db, "webhook", "list");
    assert.equal(r.status, 0);
    assert.match(r.stdout, /openclaw/);
    assert.match(r.stdout, /exec-1/);
    assert.doesNotMatch(r.stdout, /s3cret/);
    const rows = JSON.parse(r.stdout);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, "http://gw/wake");
    assert.equal(rows[0].bearer, "<set>");

    r = runDb(db, "webhook", "revoke", "--harness", "openclaw", "--id", "exec-1");
    assert.equal(r.status, 0);
    r = runDb(db, "webhook", "list");
    assert.deepEqual(JSON.parse(r.stdout), []);
    r = runDb(db, "webhook", "revoke", "--harness", "openclaw", "--id", "exec-1");
    assert.equal(r.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("webhook revoke requires an id", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    let r = runDb(db, "webhook", "list");
    assert.equal(r.status, 0);
    assert.deepEqual(JSON.parse(r.stdout), []);
    r = runDb(db, "webhook", "revoke", "--harness", "oc");
    assert.equal(r.status, 2);
    r = runDb(db, "webhook", "revoke", "--harness", "oc", "--id", "missing");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no webhook endpoint/);
    r = runDb(db, "dispatch", "list");
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unknown command/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("webhook deliveries exposes the dead-letter ledger", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { createStore } = await import("../../../../src/store/index.js");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    const store = createStore({ dbPath: db });
    const epic = store.epic.create({ title: "E" });
    const story = store.story.create({ epicId: epic.id, title: "S" });
    const task = store.task.create({ storyId: story.id, title: "T" });
    const row = store.admission.enqueue({ kind: "task", itemId: task.id, harness: "test", agentId: "a" });
    store.admission.markOffered(row.id);
    const delivery = store.delivery.ensure({ admissionId: row.id, attemptNo: 1, consumerId: "exec-1" });
    store.delivery.markDead(delivery.id, { status: 500, error: "boom" });
    store.close();

    let r = runDb(db, "webhook", "deliveries", "--status", "dead");
    assert.equal(r.status, 0);
    const { count, rows } = JSON.parse(r.stdout);
    assert.equal(count, 1);
    assert.equal(rows[0].admissionId, row.id);
    assert.equal(rows[0].consumerId, "exec-1");
    assert.equal(rows[0].status, "dead");
    assert.equal(rows[0].lastError, "boom");

    r = runDb(db, "webhook", "deliveries", "--status", "pending");
    assert.equal(JSON.parse(r.stdout).count, 0);
    r = runDb(db, "webhook", "deliveries", "--limit", "0");
    assert.equal(r.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("webhook register creates a manual endpoint and generates a bearer", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    let r = runDb(db, "webhook", "register", "--harness", "myapp", "--url", "http://127.0.0.1:9/wake");
    assert.equal(r.status, 0);
    const created = JSON.parse(r.stdout);
    assert.equal(created.harness, "myapp");
    assert.match(created.id, /^manual-[0-9a-f]{12}$/);
    assert.match(created.bearer, /^[0-9a-f]{64}$/);

    r = runDb(db, "webhook", "register", "--harness", "myapp", "--id", "e1", "--url", "http://127.0.0.1:9/wake", "--bearer", "s3cret");
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).bearer, "<set>");

    r = runDb(db, "webhook", "list", "--harness", "myapp");
    const rows = JSON.parse(r.stdout);
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.id === "e1").bearer, "<set>");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("webhook register can create a non-dispatch subscription", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    let r = runDb(db, "webhook", "register", "--topic", "release", "--id", "r1", "--url", "http://127.0.0.1:9/release");
    assert.equal(r.status, 0);
    const created = JSON.parse(r.stdout);
    assert.equal(created.topic, "release");
    assert.equal(created.id, "r1");
    assert.equal(created.harness, null);

    r = runDb(db, "webhook", "list", "--topic", "release");
    const rows = JSON.parse(r.stdout);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].topic, "release");
    assert.equal(rows[0].id, "r1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("webhook test pings each endpoint with its bearer", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, test: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/wake`;
    let r = runDb(db, "webhook", "register", "--harness", "myapp", "--id", "e1", "--url", url, "--bearer", "s3cret");
    assert.equal(r.status, 0);

    const result = await runDbAsync(db, "webhook", "test", "--harness", "myapp");
    const rows = JSON.parse(result.stdout);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ok, true);
    assert.equal(rows[0].status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].auth, "Bearer s3cret");
    assert.deepEqual(seen[0].body, { type: "ping", topic: "dispatch", id: "e1", harness: "myapp", executorId: "e1", at: seen[0].body.at });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("webhook bearer prints a token without touching the store", () => {
  const r = run("webhook", "bearer");
  assert.equal(r.status, 0);
  assert.match(r.stdout.trim(), /^[0-9a-f]{64}$/);
});

test("webhook register uses WINCH_WEBHOOK_BEARER when --bearer is absent", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    const r = runDbWithEnv(db, { WINCH_WEBHOOK_BEARER: "env-secret" }, "webhook", "register", "--harness", "myapp", "--id", "e-generic", "--url", "http://127.0.0.1:9/wake");
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).bearer, "<set>");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capability set writes the toggle and config; list reads them back", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  const db = path.join(dir, "store.sqlite");
  try {
    let r = runDb(db, "capability", "set", "workspace", "--disabled", "--config", JSON.stringify({ root: "/tmp/winch-ws" }));
    assert.equal(r.status, 0);
    const row = JSON.parse(r.stdout);
    assert.equal(row.name, "workspace");
    assert.equal(row.enabled, false);
    assert.deepEqual(row.config, { root: "/tmp/winch-ws" });

    r = runDb(db, "capability", "list");
    assert.equal(r.status, 0);
    assert.deepEqual(JSON.parse(r.stdout).map((x) => [x.name, x.enabled, x.config]), [["repo", false, {}], ["workspace", false, { root: "/tmp/winch-ws" }]]);

    r = runDb(db, "capability", "set", "workspace", "--enabled");
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).enabled, true);
    assert.deepEqual(JSON.parse(r.stdout).config, { root: "/tmp/winch-ws" }, "the toggle keeps the settings");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capability set validates the name, the config shape and the change", () => {
  let r = run("capability", "set", "nope", "--enabled");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown capability: nope \(known: workspace, repo\)/);

  r = run("capability", "set", "workspace", "--config", "[1,2]");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--config must be a JSON object/);

  r = run("capability", "set", "workspace");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /needs --enabled, --disabled or --config/);
});

test("capability set surfaces the capability's own config refusal", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  try {
    const db = path.join(dir, "store.sqlite");
    let r = runDb(db, "capability", "set", "workspace", "--config", JSON.stringify({ root: "relative-dir" }));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /config\.root must be absolute/);

    r = runDb(db, "capability", "set", "workspace", "--config", JSON.stringify({ rooot: "/tmp/x" }));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unknown config key: rooot/);

    r = runDb(db, "capability", "set", "workspace", "--config", JSON.stringify({ retentionMs: -1 }));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /retentionMs must be a non-negative integer/);

    r = runDb(db, "capability", "list");
    assert.deepEqual(JSON.parse(r.stdout)[0].config, {}, "nothing was written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capability provision gives a pre-toggle task its layer", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { createStore } = await import("../../../../src/store/index.js");
  const dir = mkdtempSync(path.join(tmpdir(), "winch-cli-"));
  try {
    const db = path.join(dir, "store.sqlite");
    let r = runDb(db, "capability", "set", "workspace", "--disabled");
    assert.equal(r.status, 0);

    const store = createStore({ dbPath: db });
    const epic = store.epic.create({ title: "E" });
    const story = store.story.create({ epicId: epic.id, title: "S" });
    const task = store.task.create({ storyId: story.id, title: "born off" });
    store.close();

    r = runDb(db, "capability", "provision", "workspace", "--item", task.id);
    assert.equal(r.status, 2, "provisioning while off would contradict the toggle");
    assert.match(r.stderr, /workspace is off/);

    r = runDb(db, "capability", "set", "workspace", "--enabled");
    assert.equal(r.status, 0);
    r = runDb(db, "capability", "provision", "workspace", "--item", task.id);
    assert.equal(r.status, 0);
    const row = JSON.parse(r.stdout);
    assert.equal(row.item_id, task.id);
    assert.equal(row.state, "active");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seed(dbPath) {
  const store = createStore({ dbPath });
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id, title: "T", status: "ready",
    assigned: "atlas", assigneeHarness: "test",
  });
  store.task.claim({ id: task.id, agentId: "atlas", harness: "test", session: "sess-atlas", consumerId: "c1" });
  const base = {
    harness: "test", agentId: "atlas", externalSessionId: "sess-atlas", consumerId: "c1",
  };
  const perm = store.hitl.open({
    kind: "permission", ...base, toolUseId: "tu-perm", toolName: "Bash",
    input: { command: "echo hi" },
  }).request;
  const poll = store.hitl.open({
    kind: "poll", ...base, toolUseId: "tu-poll", toolName: "AskUserQuestion",
    input: { questions: [{ question: "Pick one", header: "Pick", options: [{ label: "A" }, { label: "B" }] }] },
  }).request;
  store.close();
  return { perm, poll };
}

test("winch hitl returns typed sections and permission list/allow/deny mutate requests", (t) => {
  const { dir, dbPath } = tempDb("winch-cli-hitl-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { perm, poll } = seed(dbPath);

  let r = runDb(dbPath, "hitl");
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out).sort(), ["hitl", "permissions", "polls"]);
  assert.equal(out.permissions.length, 1);
  assert.equal(out.permissions[0].id, perm.id);
  assert.equal(out.polls.length, 1);
  assert.equal(out.polls[0].id, poll.id);
  assert.equal(out.polls[0].kind, "poll");

  r = runDb(dbPath, "permission", "list");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).map((x) => x.id), [perm.id]);

  r = runDb(dbPath, "permission", "allow", perm.id, "--note", "ok");
  assert.equal(r.status, 0, r.stderr);
  let body = JSON.parse(r.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.request.status, "allowed");
  assert.equal(body.request.note, "ok");
  assert.deepEqual(body.request.input, { command: "echo hi" });

  // A second request can be hard-denied.
  const store = createStore({ dbPath });
  const second = store.hitl.open({
    kind: "permission", harness: "test", agentId: "atlas", externalSessionId: "sess-atlas", consumerId: "c1",
    toolUseId: "tu-perm-2", toolName: "Bash", input: { command: "rm" },
  }).request;
  store.close();
  r = runDb(dbPath, "permission", "deny", second.id, "--note", "stop", "--interrupt");
  assert.equal(r.status, 0, r.stderr);
  body = JSON.parse(r.stdout);
  assert.equal(body.request.status, "denied");
  assert.equal(body.request.note, "stop");
  assert.equal(body.request.interrupt, true);

  // Already decided is refused.
  r = runDb(dbPath, "permission", "allow", second.id);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already denied/);

  // Permission CLI rejects a poll id; poll answer rejects a permission id.
  r = runDb(dbPath, "permission", "allow", poll.id);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not a permission request/);
  r = runDb(dbPath, "hitl", "answer", perm.id, "--answers-json", "{}");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is not a poll request/);
});

test("winch hitl answer validates options and records answers/response", (t) => {
  const { dir, dbPath } = tempDb("winch-cli-hitl-answer-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { poll } = seed(dbPath);

  let r = runDb(dbPath, "hitl", "answer", poll.id, "--answers-json", '{"Pick one":"C"}');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not an offered option/);

  r = runDb(dbPath, "hitl", "answer", poll.id, "--answers-json", '{"Nope":"A"}');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown question/);

  r = runDb(dbPath, "hitl", "answer", poll.id, "--answers-json", '{"Pick one":"A"}', "--response", "looks good");
  assert.equal(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.request.status, "answered");
  assert.deepEqual(body.request.answers, { "Pick one": "A" });
  assert.equal(body.request.response, "looks good");
});
