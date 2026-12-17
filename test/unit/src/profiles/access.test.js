import { test } from "node:test";
import assert from "node:assert/strict";
import { compileProfilesText } from "../../../../src/profiles/index.js";
import {
  authorizeToolCall,
  canBypassOwnership,
  checkConstraint,
  fullAccess,
  resolveAccess,
  visibleTools,
} from "../../../../src/profiles/access.js";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { createRuntimeToolSurface } from "../../../../src/tools/capability-grants.js";
import { TOOL_DEFS } from "../../../../src/tools/definitions.js";

const SURFACE = createRuntimeToolSurface({ capabilities: CAPABILITIES });

const { snapshot } = compileProfilesText(`profiles:
  reader:
    tools:
      backlog_get:
        allow: [id, capabilities]
        deny: [capabilities]
        allowValues:
          capabilities: [[a], [b]]
      backlog_claim:
        denyValues:
          dryRun: [true]
        allowValues:
          taskId: [TASK-1]
      backlog_capability_read:
        workspace: {}
        repo:
          read: {}
          list:
            allow: [itemId, epicId, storyId]
      backlog_capability_prepare:
        repo:
          checkout:
            allowValues:
              force: [false]
            denyValues:
              force: [true]
  worker:
    extends: reader
    tools:
      backlog_capability_bind:
        repo:
          bind:
            allow: [remote, base, branch]
            deny: [force]
  bypass:
    bypassOwnership: true
    tools:
      backlog_get: {}
  narrow:
    extends: bypass
    bypassOwnership: false
    tools: {}
`, { surface: SURFACE });
const access = (name) => resolveAccess(snapshot, name);
const full = fullAccess();

test("resolveAccess maps one profile, fails closed on unknown and widens only without profiles", () => {
  const worker = access("worker");
  assert.equal(worker.full, false);
  assert.equal(worker.profileNotFound, false);
  assert.equal(worker.bypassOwnership, false);
  assert.equal(access("missing").profileNotFound, true);
  assert.equal(authorizeToolCall(access("missing"), "backlog_get", {}).reason, "profile_not_found");
  assert.equal(resolveAccess(null, "anything").full, true);
  assert.equal(resolveAccess(null, "anything").bypassOwnership, true);
  assert.equal(canBypassOwnership(null), false);
});

test("bypassOwnership inherits and can be overridden to false", () => {
  assert.equal(canBypassOwnership(access("bypass")), true);
  assert.equal(canBypassOwnership(access("narrow")), false);
  assert.equal(canBypassOwnership(access("worker")), false);
  assert.equal(canBypassOwnership(full), true);
});

test("visibleTools returns only compiled tool grants and full access returns every tool", () => {
  const names = visibleTools(access("reader"), TOOL_DEFS).map((d) => d.name).sort();
  assert.deepEqual(names, [
    "backlog_capability_prepare",
    "backlog_capability_read",
    "backlog_claim",
    "backlog_get",
  ]);
  assert.equal(visibleTools(full, TOOL_DEFS).length, TOOL_DEFS.length);
  assert.deepEqual(visibleTools(access("missing"), TOOL_DEFS), []);
});

test("direct tool constraints report distinct reasons and deny wins over allowValues", () => {
  const reader = access("reader");
  assert.equal(authorizeToolCall(reader, "backlog_get", { id: "x" }).ok, true);
  const deniedKey = authorizeToolCall(reader, "backlog_get", { id: "x", capabilities: ["a"] });
  assert.equal(deniedKey.reason, "arg_key_denied");
  const notAllowed = authorizeToolCall(reader, "backlog_get", { id: "x", extra: 1 });
  assert.equal(notAllowed.reason, "arg_key_not_allowed");
  const valueDenied = authorizeToolCall(reader, "backlog_claim", { dryRun: true });
  assert.equal(valueDenied.reason, "arg_value_denied");
  const valueNotAllowed = authorizeToolCall(reader, "backlog_claim", { taskId: "TASK-2" });
  assert.equal(valueNotAllowed.reason, "arg_value_not_allowed");
  // Omission is allowed: presence/requiredness belongs to the tool schema.
  assert.equal(authorizeToolCall(reader, "backlog_claim", {}).ok, true);
});

test("checkConstraint handles empty allow lists and deep JSON equality", () => {
  const c = {
    allow: ["opts"],
    deny: [],
    allowValues: new Map([["opts", [[1, { a: true }]]]]),
    denyValues: new Map(),
  };
  assert.equal(checkConstraint(c, {}).ok, true);
  assert.equal(checkConstraint(c, { extra: 1 }).reason, "arg_key_not_allowed");
  assert.equal(checkConstraint(c, { opts: [1, { a: true }] }).ok, true);
  assert.equal(checkConstraint(c, { opts: [1, { a: false }] }).reason, "arg_value_not_allowed");
  const noAllow = { ...c, allow: [] };
  assert.equal(checkConstraint(noAllow, {}).ok, true);
  assert.equal(checkConstraint(noAllow, { opts: 1 }).reason, "arg_key_not_allowed");
  const emptyAllowValues = { allow: null, deny: [], allowValues: new Map([["x", []]]), denyValues: new Map() };
  assert.equal(checkConstraint(emptyAllowValues, {}).ok, true);
  assert.equal(checkConstraint(emptyAllowValues, { x: 1 }).reason, "arg_value_not_allowed");
});

test("verb dispatch checks capability, default envelope, verb and nested args with distinct reasons", () => {
  const reader = access("reader");
  assert.equal(authorizeToolCall(reader, "backlog_capability_read", { name: "repo", itemId: "T" }).ok, true);
  assert.equal(authorizeToolCall(reader, "backlog_capability_read", { name: "workspace", itemId: "T" }).ok, true);
  assert.equal(
    authorizeToolCall(reader, "backlog_capability_read", { name: "repo", verb: "list", args: { itemId: "T" } }).ok,
    true,
  );
  assert.equal(
    authorizeToolCall(reader, "backlog_capability_read", { name: "repo", verb: "list", args: { bogus: 1 } }).reason,
    "arg_key_not_allowed",
  );
  assert.equal(
    authorizeToolCall(reader, "backlog_capability_read", { name: "repo", verb: "check" }).reason,
    "verb_not_granted",
  );
  assert.equal(
    authorizeToolCall(reader, "backlog_capability_read", { name: "nope" }).reason,
    "capability_not_granted",
  );
  assert.equal(authorizeToolCall(reader, "backlog_capability_bind", {}).reason, "tool_not_granted");

  const worker = access("worker");
  assert.equal(
    authorizeToolCall(worker, "backlog_capability_bind", { capability: "repo", verb: "bind", args: { remote: "k" } }).ok,
    true,
  );
  assert.equal(
    authorizeToolCall(worker, "backlog_capability_bind", { capability: "repo", verb: "bind", args: { remote: "k", force: true } }).reason,
    "arg_key_denied",
  );
  const prepare = authorizeToolCall(reader, "backlog_capability_prepare", {
    capability: "repo", verb: "checkout", args: { force: true },
  });
  assert.equal(prepare.reason, "arg_value_denied");
  const prepareFalse = authorizeToolCall(reader, "backlog_capability_prepare", {
    capability: "repo", verb: "checkout", args: { force: false },
  });
  assert.equal(prepareFalse.ok, true);
  assert.equal(
    authorizeToolCall(reader, "backlog_capability_read", { name: "repo", verb: "prune" }).reason,
    "verb_not_granted",
  );
});
