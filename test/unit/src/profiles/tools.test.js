import { test } from "node:test";
import assert from "node:assert/strict";
import { parseYaml } from "../../../../src/profiles/yaml.js";
import { compileProfileTools } from "../../../../src/profiles/tools.js";

const FILE = "/tmp/profiles.yaml";

function compileTools(text) {
  const { doc, lineCounter, value } = parseYaml(text, FILE);
  const warnings = [];
  const tools = compileProfileTools(
    "p",
    value.profiles.p.tools,
    doc,
    lineCounter,
    warnings,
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

test("compileProfileTools compiles verb-dispatch grants by class and defaults", () => {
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
  assert.equal(read.capabilities.get("workspace").defaultEnvelope, true);
  assert.equal(read.capabilities.get("repo").defaultEnvelope, true);
  assert.deepEqual([...read.capabilities.get("repo").verbs.keys()].sort(), ["list", "read"]);

  const bind = tools.get("backlog_capability_bind").capabilities.get("repo").verbs.get("bind");
  assert.deepEqual(bind.allow, ["remote", "base", "branch"]);
  assert.deepEqual(bind.deny, ["force"]);

  assert.deepEqual(
    [...tools.get("backlog_capability_prepare").capabilities.get("repo").verbs.keys()],
    ["checkout"],
  );
  assert.deepEqual(
    [...tools.get("backlog_capability_admin").capabilities.get("repo").verbs.keys()].sort(),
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
    /matches both direct and capability tools and must use \{\}/,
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

test("compileProfileTools hides exact empty verb tools and wildcard-all grants every class verb", () => {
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
