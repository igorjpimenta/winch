import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ProfilesManager,
  compileProfilesText,
  defaultProfilesPath,
  lastGoodPath,
  loadProfilesForCli,
} from "../../../../src/capabilities/profiles.js";

const FIXED = () => new Date("2026-12-15T15:03:00Z");

function tempDir(t, prefix = "winch-profiles-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function compile(text) {
  return compileProfilesText(text);
}

async function waitFor(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

const BASIC = `profiles:
  planner:
    tools:
      backlog_get: {}
      backlog_plan:
        allow: [epic, stories]
      backlog_capability_list: {}
      backlog_capability_describe: {}
      backlog_capability_read:
        workspace: {}
        repo:
          read: {}
          list:
            allow: [storyId, epicId, itemId]
          check: {}
      backlog_capability_prepare:
        workspace:
          provision: {}
  worker:
    tools:
      backlog_accept_*: {}
      backlog_claim: {}
      backlog_get: {}
      backlog_capability_read:
        workspace: {}
        repo:
          read: {}
          list: {}
      backlog_capability_bind:
        repo:
          bind:
            allow: [remote, base, branch]
            deny: [force]
      backlog_capability_prepare:
        repo:
          checkout:
            allowValues:
              force: [false]
            allow: [force, timeoutMs]
  reviewer:
    extends: planner
    tools:
      backlog_capability_read:
        repo:
          list:
            allow: [epicId]
  operator:
    bypassOwnership: true
    tools:
      backlog_capability_admin:
        repo:
          '*': {}
`;

test("shipped profiles.yaml.example compiles cleanly and demonstrates inheritance and operator bypass", () => {
  const examplePath = path.join(import.meta.dirname, "..", "..", "..", "..", "profiles.yaml.example");
  const { snapshot, warnings } = compileProfilesText(
    fs.readFileSync(examplePath, "utf8"),
    { filePath: examplePath },
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual(snapshot.profileNames, ["operator", "planner", "reviewer", "worker"]);
  assert.equal(snapshot.profiles.get("operator").bypassOwnership, true);
  assert.equal(snapshot.profiles.get("reviewer").tools.has("backlog_plan"), true);
  const reviewerList = snapshot.profiles.get("reviewer").tools
    .get("backlog_capability_read").capabilities.get("repo").verbs.get("list");
  assert.deepEqual(reviewerList.allow, ["storyId", "itemId"]);
  const admin = snapshot.profiles.get("operator").tools
    .get("backlog_capability_admin").capabilities.get("repo");
  assert.deepEqual([...admin.verbs.keys()].sort(), ["prune", "remote_add"]);
});

test("default path is fixed under the home directory", () => {
  assert.equal(defaultProfilesPath("/home/alice"), "/home/alice/.winch/profiles.yaml");
  assert.equal(lastGoodPath("/tmp/profiles.yaml"), "/tmp/profiles.yaml.last-good");
});

test("compiles the plan's profile shape with wildcard, envelope and precedence rules", () => {
  const { snapshot, warnings } = compile(BASIC);
  assert.deepEqual(warnings, []);
  assert.deepEqual(snapshot.profileNames, ["operator", "planner", "reviewer", "worker"]);

  const planner = snapshot.profiles.get("planner");
  assert.equal(planner.tools.has("backlog_capability_bind"), false);
  const read = planner.tools.get("backlog_capability_read");
  assert.equal(read.capabilities.get("workspace").defaultEnvelope, true);
  assert.equal(read.capabilities.get("repo").defaultEnvelope, true);
  assert.deepEqual([...read.capabilities.get("repo").verbs.keys()].sort(), ["check", "list", "read"]);
  assert.deepEqual(read.capabilities.get("repo").verbs.get("list").allow, ["storyId", "epicId", "itemId"]);

  const worker = snapshot.profiles.get("worker");
  assert.equal(worker.tools.has("backlog_accept_wake"), true, "wildcard expands to the direct tool");
  assert.equal(worker.tools.get("backlog_capability_bind").capabilities.get("repo").verbs.get("bind").deny[0], "force");

  const operator = snapshot.profiles.get("operator");
  assert.equal(operator.bypassOwnership, true);
  const admin = operator.tools.get("backlog_capability_admin").capabilities.get("repo");
  assert.deepEqual([...admin.verbs.keys()].sort(), ["prune", "remote_add"]);
});

test("extends deep-merges constraint fields and lets the child override one field", () => {
  const { snapshot } = compile(BASIC);
  const reviewer = snapshot.profiles.get("reviewer");
  const list = reviewer.tools.get("backlog_capability_read").capabilities.get("repo").verbs.get("list");
  assert.deepEqual(list.allow, ["epicId"], "child allow replaces inherited allow");
  const read = reviewer.tools.get("backlog_capability_read").capabilities.get("repo").verbs.get("read");
  assert.deepEqual(read.deny, []);
  assert.equal(reviewer.tools.has("backlog_plan"), true, "unmentioned tools inherit");
  assert.equal(reviewer.tools.get("backlog_plan").constraint.allow.join(","), "epic,stories");
  assert.equal(reviewer.bypassOwnership, false);
});

test("extends chains inherit bypassOwnership and empty tools inherits baseline", () => {
  const { snapshot } = compile(`profiles:
  base:
    bypassOwnership: true
    tools:
      backlog_get: {}
  mid:
    extends: base
    tools:
      backlog_claim: {}
  leaf:
    extends: mid
    tools: {}
  override:
    extends: base
    bypassOwnership: false
    tools: {}
`);
  assert.equal(snapshot.profiles.get("mid").bypassOwnership, true);
  assert.equal(snapshot.profiles.get("mid").tools.has("backlog_get"), true);
  assert.equal(snapshot.profiles.get("leaf").tools.has("backlog_claim"), true);
  assert.equal(snapshot.profiles.get("leaf").bypassOwnership, true);
  assert.equal(snapshot.profiles.get("override").bypassOwnership, false);
  assert.equal(snapshot.profiles.get("base").tools.has("backlog_get"), true);
});

test("root and profile shape errors are refused with key paths", () => {
  assert.throws(() => compile("profiles: {}\n"), /profiles map must not be empty/);
  assert.throws(() => compile("profiles:\n  p:\n    tools: {}\n    extra: 1\n"), /profiles\.p\.extra: unknown profile key/);
  assert.throws(() => compile("other: {}\n"), /unknown root key/);
  assert.throws(() => compile("profiles:\n  p: {}\n"), /tools is required/);
  assert.throws(() => compile("profiles:\n  p:\n    tools:\n      backlog_get: {}\n      backlog_get: {}\n"), /Map keys must be unique/);
  assert.throws(() => compile("profiles:\n  p:\n    tools:\n      backlog_get: !foo {}\n"), /not allowed|tag/i);
});

test("extends refuses unknown, self and cycles", () => {
  assert.throws(() => compile("profiles:\n  p:\n    extends: nope\n"), /extends unknown profile/);
  assert.throws(() => compile("profiles:\n  p:\n    extends: p\n"), /cannot extend itself/);
  assert.throws(() => compile("profiles:\n  a:\n    extends: b\n  b:\n    extends: a\n"), /extends cycle/);
});

test("wildcards reject no-match, mixed bodies and ambiguous ties", () => {
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_*typo: {}\n"),
    /unknown tool \(pattern matched nothing\)/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_capability_*:\n        repo:\n          bind: {}\n"),
    /matches both direct and capability tools and must use \{\}/,
  );
  const mixed = compile("profiles:\n  p:\n    tools:\n      backlog_capability_*: {}\n");
  assert.equal(mixed.snapshot.profiles.get("p").tools.has("backlog_capability_list"), true);
  assert.equal(mixed.snapshot.profiles.get("p").tools.get("backlog_capability_bind").capabilities.get("repo").verbs.has("bind"), true);
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_g*t: {}\n      backlog_*et: {}\n"),
    /ambiguous wildcard patterns/,
  );
  const exact = compile(`profiles:
  p:
    tools:
      backlog_get:
        allow: [id]
      backlog_get*: {}
`);
  assert.deepEqual(
    exact.snapshot.profiles.get("p").tools.get("backlog_get").constraint.allow,
    ["id"],
    "exact key beats a wildcard with the same specificity",
  );
});

test("verb-dispatch bodies enforce class admission, empty bodies and wildcard expansion", () => {
  const hidden = compile("profiles:\n  p:\n    tools:\n      backlog_capability_read: {}\n");
  assert.equal(hidden.snapshot.profiles.get("p").tools.has("backlog_capability_read"), false, "exact {} hides a verb tool");
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        repo: {}\n"),
    /empty capability entry/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        workspace:\n          '*': {}\n"),
    /wildcard admits no .* verbs/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        repo:\n          checkout: {}\n"),
    /class prepare/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        repo:\n          nope: {}\n"),
    /unknown verb/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        '*': { nope: {} }\n"),
    /matched no capability valid/,
  );
  const ok = compile(`profiles:
  p:
    tools:
      backlog_capability_read:
        repo:
          read: {}
      backlog_capability_prepare:
        repo:
          '*': {}
`);
  const p = ok.snapshot.profiles.get("p");
  assert.equal(p.tools.get("backlog_capability_read").capabilities.get("repo").defaultEnvelope, true);
  assert.deepEqual(
    [...p.tools.get("backlog_capability_prepare").capabilities.get("repo").verbs.keys()].sort(),
    ["checkout"],
  );
});

test("constraints validate argument keys and required allow coverage against the schema", () => {
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_plan:\n        allow: [epic]\n"),
    /allow must include required arg stories/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_get:\n        deny: [nope]\n"),
    /unknown arg "nope".*schema properties/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_capability_prepare:\n        repo:\n          checkout:\n            allowValues:\n              nope: [true]\n"),
    /allowValues\.nope: unknown arg "nope"/,
  );
  // Schema-owned types/enums are not validated at load; JSON values are.
  const ok = compile("profiles:\n  p:\n    tools:\n      backlog_get:\n        allowValues:\n          id: [123]\n        denyValues:\n          capabilities: [\"weird\"]\n");
  const c = ok.snapshot.profiles.get("p").tools.get("backlog_get").constraint;
  assert.deepEqual(c.allowValues.get("id"), [123]);
  assert.deepEqual(c.denyValues.get("capabilities"), ["weird"]);
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_plan:\n        allow: [epic, stories]\n        allowValues:\n          epic: [.inf]\n"),
    /JSON-compatible/,
  );
});

test("deny wins conflicts drop allow entries and value maps, with per-profile warnings", () => {
  const { snapshot, warnings } = compile(`profiles:
  worker:
    tools:
      backlog_capability_prepare:
        repo:
          checkout:
            allow: [force, timeoutMs]
            deny: [timeoutMs]
            allowValues:
              force: [false]
              timeoutMs: [1]
            denyValues:
              force: [false]
  child:
    extends: worker
    tools:
      backlog_capability_prepare:
        repo:
          checkout:
            deny: [timeoutMs]
`);
  const checkout = snapshot.profiles.get("worker").tools.get("backlog_capability_prepare")
    .capabilities.get("repo").verbs.get("checkout");
  assert.deepEqual(checkout.allow, ["force"]);
  assert.equal(checkout.allowValues.has("force"), false);
  assert.equal(checkout.allowValues.has("timeoutMs"), false);
  assert.equal(checkout.denyValues.has("force"), true, "denyValues keeps winning against the dropped allowValues");
  const texts = warnings.map((w) => w.message);
  assert.ok(texts.some((t) => t.includes("profiles.worker.tools.backlog_capability_prepare.repo.checkout.allow.timeoutMs dropped")));
  assert.ok(texts.some((t) => t.includes("profiles.worker.tools.backlog_capability_prepare.repo.checkout.allowValues.force dropped (denyValues also constrains force)")));
  assert.ok(texts.some((t) => t.includes("profiles.worker.tools.backlog_capability_prepare.repo.checkout.allowValues.timeoutMs dropped (deny forbids timeoutMs)")));
  assert.ok(texts.some((t) => t.includes("profiles.child.tools.backlog_capability_prepare.repo.checkout.allowValues.force")));
});

test("warning comments are appended once before last-good refresh and watcher self-writes are ignored", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "profiles.yaml");
  fs.writeFileSync(file, `profiles:
  p:
    tools:
      backlog_capability_prepare:
        repo:
          checkout:
            allowValues:
              force: [false]
            denyValues:
              force: [true]
`);
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const manager = new ProfilesManager({ filePath: file, logger, clock: FIXED, watchIntervalMs: 50 });
  t.after(() => manager.close());
  const started = manager.start();
  assert.equal(started.mode, "loaded");
  const active = fs.readFileSync(file, "utf8");
  assert.match(active, /# --- winch warning at 2026-12-15T15:03:00Z ---/);
  assert.equal((active.match(/# --- winch warning/g) ?? []).length, 1);
  assert.equal(fs.readFileSync(lastGoodPath(file), "utf8"), active);
  assert.ok(logs.some((line) => line.includes("deny wins:")));
  const reloadsBefore = logs.filter((line) => line.includes("profiles loaded")).length;
  manager.check();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(logs.filter((line) => line.includes("profiles loaded")).length, reloadsBefore, "self-write does not reload");
});

test("startup invalid without last-good refuses and leaves a rejected copy with line and column", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "profiles.yaml");
  const body = "profiles:\n  worker:\n    tools:\n      backlog_typo: {}\n";
  fs.writeFileSync(file, body);
  const manager = new ProfilesManager({ filePath: file, logger: null, clock: FIXED });
  assert.throws(() => manager.start(), /refused profiles file/);
  assert.equal(fs.existsSync(file), false, "invalid active file was renamed");
  const rejected = fs.readdirSync(dir).find((name) => name.endsWith(".rejected"));
  assert.equal(rejected, "profiles.yaml.20261215T150300Z.rejected");
  const text = fs.readFileSync(path.join(dir, rejected), "utf8");
  assert.ok(text.startsWith(body), "original body bytes preserved");
  assert.match(text, /# --- winch rejected this file at 2026-12-15T15:03:00Z ---/);
  assert.match(text, /# error: profiles\.worker\.tools\.backlog_typo: unknown tool \(pattern matched nothing\)/);
  assert.match(text, /# at: line 4, column 7/);
  assert.match(text, /# fix: correct the file/);
});

test("invalid startup with last-good restores it and serves; rejected copies never overwrite", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "profiles.yaml");
  fs.writeFileSync(file, `profiles:
  p:
    tools:
      backlog_get: {}
`);
  const first = new ProfilesManager({ filePath: file, logger: null, clock: FIXED });
  first.start();
  first.close();
  const lastGood = fs.readFileSync(lastGoodPath(file), "utf8");
  fs.writeFileSync(file, "profiles:\n  p:\n    tools:\n      missing_tool: {}\n");
  const second = new ProfilesManager({ filePath: file, logger: null, clock: FIXED });
  t.after(() => second.close());
  const result = second.start();
  assert.equal(result.mode, "last-good");
  assert.equal(fs.readFileSync(file, "utf8"), lastGood);
  const rejected = fs.readdirSync(dir).filter((name) => name.endsWith(".rejected"));
  assert.equal(rejected.length, 1);
  // A second bad file in the same second gets a distinct rejected name.
  fs.writeFileSync(file, "profiles: {}\n");
  second.check();
  const rejected2 = fs.readdirSync(dir).filter((name) => name.endsWith(".rejected"));
  assert.equal(rejected2.length, 2);
  assert.equal(fs.readFileSync(file, "utf8"), lastGood);
});

test("reload swaps a valid snapshot, rejects bad edits and keeps serving last-good", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "profiles.yaml");
  fs.writeFileSync(file, `profiles:
  p:
    tools:
      backlog_get: {}
`);
  const manager = new ProfilesManager({ filePath: file, logger: null, clock: FIXED, watchIntervalMs: 50 });
  t.after(() => manager.close());
  manager.start();
  assert.equal(manager.snapshot.profiles.has("p"), true);

  fs.writeFileSync(file, `profiles:
  q:
    tools:
      backlog_claim: {}
`);
  assert.equal(
    await waitFor(() => manager.snapshot.profiles.has("q")),
    true,
  );

  fs.writeFileSync(file, "profiles:\n  p:\n    tools:\n      nope: {}\n");
  assert.equal(
    await waitFor(() => fs.readdirSync(dir).some((name) => name.endsWith(".rejected"))),
    true,
  );
  assert.equal(manager.snapshot.profiles.has("q"), true, "old snapshot stays active");
  assert.equal(fs.readFileSync(file, "utf8"), fs.readFileSync(lastGoodPath(file), "utf8"));
  const rejected = fs.readdirSync(dir).filter((name) => name.endsWith(".rejected"));
  assert.equal(rejected.length, 1);
});

test("watcher starts when the fixed path is absent and loads a file created later", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "profiles.yaml");
  const manager = new ProfilesManager({ filePath: file, logger: null, clock: FIXED, watchIntervalMs: 50 });
  t.after(() => manager.close());
  const started = manager.start();
  assert.equal(started.mode, "absent");
  assert.equal(manager.loaded, false);
  fs.writeFileSync(file, `profiles:
  p:
    tools:
      backlog_get: {}
`);
  assert.equal(await waitFor(() => manager.loaded), true);
  assert.deepEqual(manager.snapshot.profileNames, ["p"]);
});

test("CLI loader refuses absent active file even with last-good, and falls back on invalid YAML", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "profiles.yaml");
  fs.writeFileSync(lastGoodPath(file), `profiles:
  p:
    tools:
      backlog_get: {}
`);
  assert.throws(() => loadProfilesForCli({ filePath: file, logger: null, clock: FIXED }), /profiles file not found/);

  fs.writeFileSync(file, "profiles:\n  q:\n    tools:\n      nope: {}\n");
  const snapshot = loadProfilesForCli({ filePath: file, logger: null, clock: FIXED });
  assert.equal(snapshot.profiles.has("p"), true);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith(".rejected")).length, 1);
});
