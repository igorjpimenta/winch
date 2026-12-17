import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { parseYaml } from "../../../../src/profiles/yaml.js";
import { compileProfileTools } from "../../../../src/profiles/tools.js";
import { createRuntimeToolSurface } from "../../../../src/tools/capability-grants.js";

const FILE = "/tmp/profiles.yaml";
const SURFACE = createRuntimeToolSurface({ capabilities: CAPABILITIES });

function compileTools(text) {
  const { doc, lineCounter, value } = parseYaml(text, FILE);
  const warnings = [];
  const tools = compileProfileTools(
    "p",
    value.profiles.p.tools,
    doc,
    lineCounter,
    warnings,
    SURFACE,
  );
  return { tools, warnings };
}

test("compileProfileTools expands wildcards and lets exact keys win", () => {
  const { tools, warnings } = compileTools(`profiles:
  p:
    tools:
      backlog_get:
        allow: [id]
      backlog_get*: {}
      backlog_accept_*: {}
      backlog_claim: {}
`);
  assert.deepEqual(warnings, []);
  assert.equal(tools.has("backlog_accept_wake"), true);
  assert.equal(tools.has("backlog_claim"), true);
  assert.deepEqual(tools.get("backlog_get").constraint.allow, ["id"]);
  assert.equal(tools.get("backlog_get").kind, "direct");
  assert.equal(tools.get("backlog_claim").kind, "direct");
});

test("compileProfileTools compiles dispatch grants by admitted actions and defaults", () => {
  const { tools, warnings } = compileTools(`profiles:
  p:
    tools:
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
          '*': {}
      backlog_capability_admin:
        repo:
          '*': {}
      backlog_capability_*: {}
`);
  assert.deepEqual(warnings, []);
  const read = tools.get("backlog_capability_read");
  assert.equal(read.kind, "dispatch");
  assert.deepEqual([...read.entities.get("workspace").keys()], [""]);
  assert.deepEqual([...read.entities.get("repo").keys()].sort(), ["", "list", "read"]);

  const bind = tools.get("backlog_capability_bind").entities.get("repo").get("bind");
  assert.deepEqual(bind.allow, ["remote", "base", "branch"]);
  assert.deepEqual(bind.deny, ["force"]);

  assert.deepEqual(
    [...tools.get("backlog_capability_prepare").entities.get("repo").keys()],
    ["checkout"],
  );
  assert.deepEqual(
    [...tools.get("backlog_capability_admin").entities.get("repo").keys()].sort(),
    ["prune", "remote_add"],
  );
  assert.equal(tools.has("backlog_capability_list"), true);
  assert.equal(tools.has("backlog_capability_describe"), true);
});

test("compileProfileTools fails closed on unknown or ambiguous tools and verbs", () => {
  assert.throws(
    () => compileTools("profiles:\n  p:\n    tools:\n      backlog_*typo: {}\n"),
    /unknown tool \(pattern matched nothing\)/,
  );
  assert.throws(
    () => compileTools("profiles:\n  p:\n    tools:\n      backlog_capability_*:\n        repo:\n          bind: {}\n"),
    /matches both direct and dispatched tools and must use \{\}/,
  );
  assert.throws(
    () =>
      compileTools(
        "profiles:\n  p:\n    tools:\n      backlog_g*t: {}\n      backlog_*et: {}\n",
      ),
    /ambiguous wildcard patterns for backlog_get/,
  );
  assert.throws(
    () => compileTools("profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        repo: {}\n"),
    /empty capability entry grants no verbs/,
  );
  assert.throws(
    () =>
      compileTools(
        "profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        workspace:\n          '*': {}\n",
      ),
    /wildcard admits no .* verbs/,
  );
  assert.throws(
    () =>
      compileTools(
        "profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        repo:\n          checkout: {}\n",
      ),
    /verb "checkout" is class prepare and is not admitted/,
  );
  assert.throws(
    () =>
      compileTools(
        "profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        repo:\n          nope: {}\n",
      ),
    /unknown verb "nope" for capability repo/,
  );
  assert.throws(
    () =>
      compileTools(
        "profiles:\n  p:\n    tools:\n      backlog_capability_bind:\n        '*': { nope: {} }\n",
      ),
    /capability wildcard '\*' matched no capability valid/,
  );
});

test("compileProfileTools hides exact empty dispatch tools and wildcard-all grants every admitted action", () => {
  const hidden = compileTools("profiles:\n  p:\n    tools:\n      backlog_capability_read: {}\n");
  assert.equal(hidden.tools.has("backlog_capability_read"), false);

  const prepareHidden = compileTools("profiles:\n  p:\n    tools:\n      backlog_capability_prepare: {}\n");
  assert.equal(prepareHidden.tools.has("backlog_capability_prepare"), false);

  const all = compileTools("profiles:\n  p:\n    tools:\n      backlog_capability_*: {}\n");
  assert.equal(all.tools.has("backlog_capability_read"), true);
  assert.equal(all.tools.has("backlog_capability_bind"), true);
  assert.equal(all.tools.has("backlog_capability_prepare"), true);
  assert.equal(all.tools.has("backlog_capability_admin"), true);
  assert.equal(all.tools.has("backlog_capability_list"), true);
  assert.equal(all.tools.has("backlog_capability_describe"), true);
});

test("entity wildcard reports skipped capabilities instead of swallowing errors", () => {
  const { tools, warnings } = compileTools(`profiles:
  p:
    tools:
      backlog_capability_read:
        '*':
          read: {}
`);
  const read = tools.get("backlog_capability_read");
  assert.equal(read.entities.has("repo"), true);
  assert.equal(read.entities.has("workspace"), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /capability wildcard skipped workspace for backlog_capability_read/);
});
