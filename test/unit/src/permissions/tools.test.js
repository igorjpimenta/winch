import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { parseYaml } from "../../../../src/permissions/yaml.js";
import { compileProfileTools } from "../../../../src/permissions/tools.js";
import { compilePermissionsText } from "../../../../src/permissions/index.js";
import { authorizeToolCall, resolveAccess, shouldAskToolCall } from "../../../../src/permissions/access.js";
import { createRuntimeToolSurface } from "../../../../src/tools/tool-surface.js";

const FILE = "/tmp/permissions.yaml";
const SURFACE = createRuntimeToolSurface({ capabilities: CAPABILITIES });

function compile(text) {
  return compilePermissionsText(text, { surface: SURFACE });
}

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

test("ask map compiles direct, dispatched, default envelope and wildcard entries", () => {
  const { snapshot, warnings } = compile(`profiles:
  base:
    tools:
      backlog_get: {}
      backlog_update: {}
      backlog_accept_*: {}
      backlog_capability_read:
        repo:
          read: {}
          list: {}
        workspace: {}
      backlog_capability_prepare:
        repo:
          '*': {}
    ask:
      backlog_update: true
      backlog_accept_*: true
      backlog_capability_read:
        repo:
          read: true
        workspace: {}
      backlog_capability_prepare:
        repo:
          '*': true
  child:
    extends: base
    tools:
      backlog_append: {}
    ask:
      backlog_get: true
      backlog_update: false
`);
  assert.deepEqual(warnings, []);
  const base = resolveAccess(snapshot, "base");
  assert.equal(shouldAskToolCall(base, "backlog_update", {}), true);
  assert.equal(shouldAskToolCall(base, "backlog_accept_wake", {}), true);
  assert.equal(shouldAskToolCall(base, "backlog_get", {}), false);
  assert.equal(
    shouldAskToolCall(base, "backlog_capability_read", { name: "repo", verb: "read", itemId: "T" }),
    true,
  );
  assert.equal(
    shouldAskToolCall(base, "backlog_capability_read", { name: "repo", verb: "list", itemId: "T" }),
    false,
  );
  assert.equal(
    shouldAskToolCall(base, "backlog_capability_read", { name: "workspace", itemId: "T" }),
    true,
  );
  assert.equal(
    shouldAskToolCall(base, "backlog_capability_prepare", { capability: "repo", verb: "checkout", itemId: "T" }),
    true,
  );

  const child = resolveAccess(snapshot, "child");
  assert.equal(shouldAskToolCall(child, "backlog_get", {}), true);
  assert.equal(shouldAskToolCall(child, "backlog_update", {}), false);
  assert.equal(shouldAskToolCall(child, "backlog_accept_wake", {}), true);
  assert.equal(snapshot.askCount, 8);
});

test("invalid, unknown and ungranted ask entries warn and drop while the profile still compiles", () => {
  const { snapshot, warnings } = compile(`profiles:
  p:
    tools:
      backlog_get: {}
      backlog_capability_bind:
        repo:
          bind: {}
    ask:
      backlog_missing: true
      backlog_plan: true
      backlog_get: nope
      backlog_update: true
      backlog_capability_bind:
        workspace:
          provision: true
        repo:
          checkout: true
          bind: nope
          nope: true
`);
  assert.ok(warnings.length >= 7);
  assert.ok(warnings.some((w) => /unknown tool/.test(w.message)));
  assert.ok(warnings.some((w) => /not granted to profile p/.test(w.message)));
  assert.ok(warnings.some((w) => /must be true or false/.test(w.message)));
  assert.ok(warnings.some((w) => /unknown verb "nope"/.test(w.message)));
  assert.ok(warnings.some((w) => /is class prepare/.test(w.message)));
  const access = resolveAccess(snapshot, "p");
  assert.equal(shouldAskToolCall(access, "backlog_get", {}), false);
  assert.equal(shouldAskToolCall(access, "backlog_update", {}), false);
  assert.equal(authorizeToolCall(access, "backlog_update", {}).reason, "tool_not_granted");
});

test("profile deny wins before ask is ever considered", () => {
  const { snapshot, warnings } = compile(`profiles:
  p:
    tools:
      backlog_claim:
        denyValues:
          dryRun: [true]
      backlog_get:
        allow: [id]
    ask:
      backlog_claim: true
      backlog_get: true
`);
  assert.deepEqual(warnings, []);
  const access = resolveAccess(snapshot, "p");
  const denied = authorizeToolCall(access, "backlog_claim", { dryRun: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "arg_value_denied");
  assert.equal(authorizeToolCall(access, "backlog_claim", { dryRun: false }).ok, true);
  assert.equal(shouldAskToolCall(access, "backlog_claim", { dryRun: false }), true);
  assert.equal(shouldAskToolCall(access, "backlog_get", { id: "x" }), true);
});

test("unavailable permissions and missing profiles never ask", () => {
  const { snapshot } = compile(`profiles:
  p:
    tools:
      backlog_get: {}
    ask:
      backlog_get: true
`);
  assert.equal(shouldAskToolCall(resolveAccess(null, null), "backlog_get", {}), false);
  assert.equal(shouldAskToolCall(resolveAccess(snapshot, "missing"), "backlog_get", {}), false);
});
