import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  compilePermissions,
  compilePermissionsText,
  parsePermissions,
} from "../../../../src/permissions/compile.js";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { createRuntimeToolSurface } from "../../../../src/tools/tool-surface.js";

const SURFACE = createRuntimeToolSurface({ capabilities: CAPABILITIES });

function compile(text, options) {
  return compilePermissionsText(text, { surface: SURFACE, ...options });
}

const BASIC = `profiles:
  planner:
    tools:
      backlog_get: {}
      backlog_plan:
        allow: [epic, stories]
      backlog_capability_read:
        workspace: {}
        repo:
          read: {}
          list:
            allow: [storyId, epicId, itemId]
  worker:
    tools:
      backlog_accept_*: {}
      backlog_claim: {}
      backlog_capability_bind:
        repo:
          bind:
            allow: [remote, base, branch]
            deny: [force]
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

test("compilePermissionsText compiles the shipped permissions.yaml.example cleanly", () => {
  const examplePath = path.join(import.meta.dirname, "..", "..", "..", "..", "permissions.yaml.example");
  const { snapshot, warnings } = compilePermissionsText(
    fs.readFileSync(examplePath, "utf8"),
    { filePath: examplePath, surface: SURFACE },
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual(snapshot.profileNames, ["operator", "planner", "reviewer", "worker"]);
  assert.equal(snapshot.filePath, examplePath);
  assert.equal(snapshot.profiles.get("operator").bypassOwnership, true);
  assert.equal(snapshot.profiles.get("reviewer").tools.has("backlog_plan"), true);
  const reviewerList = snapshot.profiles.get("reviewer").tools
    .get("backlog_capability_read").entities.get("repo").get("list");
  assert.deepEqual(reviewerList.allow, ["storyId", "itemId"]);
  const admin = snapshot.profiles.get("operator").tools
    .get("backlog_capability_admin").entities.get("repo");
  assert.deepEqual([...admin.keys()].sort(), ["prune", "remote_add"]);
});

test("compilePermissionsText builds a sorted snapshot with tool counts and aliases", () => {
  const { snapshot, warnings } = compile(BASIC, { filePath: "/tmp/permissions.yaml" });
  assert.deepEqual(warnings, []);
  assert.deepEqual(snapshot.profileNames, ["operator", "planner", "reviewer", "worker"]);
  assert.equal(snapshot.filePath, "/tmp/permissions.yaml");
  assert.equal(snapshot.toolCount, [...snapshot.profiles.values()]
    .reduce((sum, profile) => sum + profile.toolCount, 0));
  assert.equal(snapshot.profiles.get("worker").tools.has("backlog_accept_wake"), true);
  assert.equal(snapshot.profiles.get("operator").bypassOwnership, true);
  assert.equal(parsePermissions, compilePermissionsText);
  assert.equal(compilePermissions, compilePermissionsText);
});

test("extends deep-merges constraint fields and lets the child override one field", () => {
  const { snapshot } = compile(BASIC);
  const reviewer = snapshot.profiles.get("reviewer");
  const list = reviewer.tools.get("backlog_capability_read").entities.get("repo").get("list");
  assert.deepEqual(list.allow, ["epicId"], "child allow replaces inherited allow");
  const read = reviewer.tools.get("backlog_capability_read").entities.get("repo").get("read");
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
  assert.throws(() => compile("[]\n"), /root must be a map/);
  assert.throws(() => compile("other: {}\n"), /unknown root key/);
  assert.throws(() => compile("{}\n"), /missing profiles map/);
  assert.throws(() => compile("profiles: []\n"), /profiles must be a map/);
  assert.throws(() => compile("profiles:\n  p: []\n"), /profile must be a map/);
  assert.throws(
    () => compile("profiles:\n  p:\n    tools: {}\n    extra: 1\n"),
    /profiles\.p\.extra: unknown profile key/,
  );
  assert.throws(() => compile("profiles:\n  p: {}\n"), /tools is required/);
  assert.throws(
    () => compile("profiles:\n  p:\n    extends: ''\n    tools: {}\n"),
    /extends must be a non-empty profile name/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    bypassOwnership: yes\n    tools: {}\n"),
    /bypassOwnership must be a boolean/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    tools: []\n"),
    /tools must be a map/,
  );
  assert.throws(
    () => compile("profiles:\n  p:\n    tools:\n      backlog_get: {}\n      backlog_get: {}\n"),
    /Map keys must be unique/,
  );
});

test("extends refuses unknown, self and cyclic parents", () => {
  assert.throws(() => compile("profiles:\n  p:\n    extends: nope\n"), /extends unknown profile/);
  assert.throws(() => compile("profiles:\n  p:\n    extends: p\n"), /cannot extend itself/);
  assert.throws(() => compile("profiles:\n  a:\n    extends: b\n  b:\n    extends: a\n"), /extends cycle/);
});

test("compilePermissionsText accepts capability extensions supplied at runtime", () => {
  const yaml = `profiles:
  operator:
    tools:
      backlog_capability_prepare:
        repo:
          github_sync:
            allow: [storyId]
`;
  assert.throws(() => compile(yaml), /unknown verb "github_sync"/);
  const repo = CAPABILITIES.repo;
  const capabilities = {
    ...CAPABILITIES,
    repo: {
      ...repo,
      meta: {
        ...repo.meta,
        verbs: {
          ...repo.meta.verbs,
          github_sync: {
            class: "prepare",
            network: true,
            args: { type: "object", properties: { storyId: { type: "string" } } },
          },
        },
      },
    },
  };
  const extensionSurface = createRuntimeToolSurface({ capabilities });
  const { snapshot } = compile(yaml, { surface: extensionSurface });
  const verb = snapshot.profiles.get("operator").tools
    .get("backlog_capability_prepare").entities.get("repo").get("github_sync");
  assert.deepEqual(verb.allow, ["storyId"]);
});

test("compilePermissionsText refuses to compile without an explicit tool surface", () => {
  assert.throws(
    () => compilePermissionsText("profiles:\n  p:\n    tools:\n      backlog_get: {}\n"),
    /requires a tool grant surface/,
  );
});
