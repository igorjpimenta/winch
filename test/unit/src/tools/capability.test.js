import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { makeHarness, ATLAS, WORKER } from "./_harness.js";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { compilePermissionsText } from "../../../../src/permissions/index.js";
import { resolveAccess } from "../../../../src/permissions/access.js";
import { createRuntimeToolSurface } from "../../../../src/tools/tool-surface.js";
import { createCapabilityGrantAdapter } from "../../../../src/tools/capability.js";
import { CAPABILITY_TOOL_META } from "../../../../src/tools/definitions.js";

const SURFACE = createRuntimeToolSurface({ capabilities: CAPABILITIES });
const SNAPSHOT = compilePermissionsText(`profiles:
  worker:
    tools:
      backlog_capability_bind:
        repo:
          bind: {}
      backlog_capability_prepare:
        repo:
          checkout: {}
      backlog_get: {}
  planner:
    tools:
      backlog_capability_read:
        repo: {}
  constrained:
    tools:
      backlog_capability_prepare:
        repo:
          checkout:
            allowValues:
              force: [false]
  bind_no_bypass:
    tools:
      backlog_capability_bind:
        repo:
          bind: {}
  bypass:
    bypassOwnership: true
    tools:
      backlog_capability_bind:
        repo:
          bind: {}
`, { surface: SURFACE }).snapshot;
const WORKER_ACCESS = resolveAccess(SNAPSHOT, "worker");
const PLANNER_ACCESS = resolveAccess(SNAPSHOT, "planner");
const CONSTRAINED_ACCESS = resolveAccess(SNAPSHOT, "constrained");
const BIND_NO_BYPASS_ACCESS = resolveAccess(SNAPSHOT, "bind_no_bypass");
const BYPASS_ACCESS = resolveAccess(SNAPSHOT, "bypass");

let h;
beforeEach(() => { h = makeHarness("winch-cap-"); });
afterEach(() => h.teardown());

test("backlog_capability_list names what the deployment implements and whether it is on", async () => {
  const res = await h.call("backlog_capability_list", {}, ATLAS);
  assert.equal(res.details.status, "ok");
  const rows = JSON.parse(res.content[0].text);
  assert.deepEqual(rows.map((r) => [r.name, r.enabled]), [["repo", true], ["workspace", true]]);
  const repo = rows.find((r) => r.name === "repo");
  assert.deepEqual(repo.appliesTo, ["task"]);
  assert.match(repo.summary, /worktree/);
  assert.match(repo.satisfiedBy, /capability_prepare checkout/);

  h.store.capability.set("workspace", { enabled: false });
  const off = await h.call("backlog_capability_list", {}, ATLAS);
  assert.deepEqual(JSON.parse(off.content[0].text).map((r) => [r.name, r.enabled]), [["repo", false], ["workspace", false]]);
});

test("backlog_capability_list hides a stale row for an unimplemented name", async () => {
  h.store.db.prepare("INSERT INTO capabilities(name, enabled, config_json, updated_at) VALUES ('ghost', 1, '{}', 1)").run();
  const res = await h.call("backlog_capability_list", {}, ATLAS);
  assert.deepEqual(JSON.parse(res.content[0].text).map((r) => r.name), ["repo", "workspace"]);
});

test("backlog_capability_read returns the capability's data block", async () => {
  const { task } = h.seedReadyTask();
  const res = await h.call("backlog_capability_read", { name: "workspace", itemId: task.id }, ATLAS);
  assert.equal(res.details.status, "ok");
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.name, "workspace");
  assert.equal(body.itemId, task.id);
  assert.equal(body.enabled, true);
  assert.equal(body.data.state, "active");
  assert.equal(body.data.path, h.store.workspace.get(task.id).path);
  assert.equal(body.data.exists, true);
});

test("backlog_capability_read distinguishes a declaration from a satisfied layer", async () => {
  const { story } = h.seedReadyTask();
  const task = h.store.task.create({ storyId: story.id, title: "T-decl", capabilities: ["repo"] });

  const res = await h.call("backlog_capability_read", { name: "repo", itemId: task.id }, ATLAS);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.declared, true);
  assert.equal(body.applies, true);
  assert.equal(body.enabled, true);
  assert.equal(body.satisfied, false);
  assert.equal(body.unmet, "unbound");
});

test("backlog_capability_read never provisions a missing layer", async () => {
  const { story } = h.seedReadyTask();
  h.store.capability.set("workspace", { enabled: false });
  const task = h.store.task.create({ storyId: story.id, title: "T-off" });
  h.store.capability.set("workspace", { enabled: true });

  const res = await h.call("backlog_capability_read", { name: "workspace", itemId: task.id }, ATLAS);
  const body = JSON.parse(res.content[0].text);
  assert.deepEqual(body.data, { state: null, path: null, since: null, exists: false });
  assert.equal(h.store.workspace.get(task.id), null, "the read creates no row");
});

test("backlog_capability_read refuses an unknown item and an unknown capability", async () => {
  const { task } = h.seedReadyTask();
  const item = await h.call("backlog_capability_read", { name: "workspace", itemId: "TASK-nope" }, ATLAS);
  assert.equal(item.details.reason, "not_found");

  const name = await h.call("backlog_capability_read", { name: "workpsace", itemId: task.id }, ATLAS);
  assert.equal(name.details.reason, "not_found");
  assert.equal(name.details.capability, "workpsace");
});

test("every declared verb ships its own action and no action is undeclared", () => {
  for (const [name, capability] of Object.entries(CAPABILITIES)) {
    const declared = Object.keys(capability.meta.verbs ?? {});
    const implemented = Object.keys(capability.actions ?? {});
    assert.deepEqual(implemented.sort(), declared.sort(), `${name} verbs and actions diverged`);
    for (const verb of declared) {
      assert.equal(typeof capability.actions[verb], "function", `${name}.${verb} has no action`);
    }
  }
});

test("capability_list carries the declared verb count and tool-facing satisfiedBy", async () => {
  const res = await h.call("backlog_capability_list", {}, ATLAS);
  const rows = JSON.parse(res.content[0].text);
  const repo = rows.find((r) => r.name === "repo");
  const workspace = rows.find((r) => r.name === "workspace");
  assert.equal(repo.verbs, 7);
  assert.equal(workspace.verbs, 1);
  assert.equal(repo.satisfiedBy, "backlog_capability_bind bind, then backlog_capability_prepare checkout");
  assert.equal(workspace.satisfiedBy, "created with the task");
});

test("describe returns verbs at one level and one verb schema at the next", async () => {
  const all = await h.call("backlog_capability_describe", { capability: "repo" });
  assert.equal(all.details.status, "ok");
  const body = JSON.parse(all.content[0].text);
  assert.deepEqual(body.verbs.map((v) => v.verb), ["bind", "check", "checkout", "list", "prune", "read", "remote_add"]);
  const check = body.verbs.find((v) => v.verb === "check");
  assert.equal(check.class, "read");
  assert.equal(check.network, true);
  const checkout = body.verbs.find((v) => v.verb === "checkout");
  assert.equal(checkout.class, "prepare");
  assert.equal(checkout.network, true);
  assert.equal(body.verbs.some((v) => "args" in v), false, "level 2 carries no schemas");

  const one = await h.call("backlog_capability_describe", { capability: "repo", verb: "bind" });
  const schema = JSON.parse(one.content[0].text);
  assert.equal(schema.class, "bind");
  assert.equal(schema.network, false);
  assert.deepEqual(schema.args.required, ["remote"]);
  assert.deepEqual(Object.keys(schema.args.properties), ["remote", "base", "branch", "force"]);

  const bad = await h.call("backlog_capability_describe", { capability: "repo", verb: "fetch" });
  assert.equal(bad.details.reason, "rejected");
  assert.match(bad.content[0].text, /unknown verb "fetch".*declared verbs: bind, check, checkout, list, prune, read, remote_add/);
});

test("bind admits only registered keys; admin refuses bind and supports remote_add", async () => {
  const { task } = h.seedReadyTask();
  const raw = `/tmp/winch-cap-verbs-${task.id}`;

  const refused = await h.call("backlog_capability_bind", {
    capability: "repo", verb: "bind", itemId: task.id, args: { remote: raw },
  }, ATLAS);
  assert.equal(refused.details.reason, "rejected");
  assert.match(refused.content[0].text, /not a registered remote/);

  const added = await h.call("backlog_capability_admin", {
    capability: "repo", verb: "remote_add", args: { remote: raw },
  }, ATLAS);
  assert.equal(added.details.status, "ok");
  const registered = JSON.parse(added.content[0].text);

  const bound = await h.call("backlog_capability_bind", {
    capability: "repo", verb: "bind", itemId: task.id, args: { remote: registered.id, base: "trunk" },
  }, ATLAS);
  assert.equal(bound.details.status, "ok");
  const body = JSON.parse(bound.content[0].text);
  assert.equal(body.state, "bound");
  assert.equal(body.base, "trunk");
  assert.equal(body.branch, `winch/${task.id}`);
  assert.equal(existsSync(body.path), false, "bind never clones");

  const other = h.seedReadyTask().task;
  const adminBind = await h.call("backlog_capability_admin", {
    capability: "repo", verb: "bind", itemId: other.id, args: { remote: `/tmp/winch-admin-bind-${other.id}` },
  }, ATLAS);
  assert.equal(adminBind.details.reason, "rejected");
  assert.match(adminBind.content[0].text, /repo: bind is a bind verb — call backlog_capability_bind/);
});

test("capability tools accept only their declared argument names", async () => {
  const { task } = h.seedReadyTask();
  const wrongName = await h.call("backlog_capability_read", { capability: "repo", itemId: task.id }, ATLAS);
  assert.equal(wrongName.details.reason, "rejected");
  assert.match(wrongName.content[0].text, /backlog_capability_read: name is required/);

  const wrongCapability = await h.call("backlog_capability_bind", { name: "repo", verb: "bind", itemId: task.id }, ATLAS);
  assert.equal(wrongCapability.details.reason, "rejected");
  assert.match(wrongCapability.content[0].text, /backlog_capability_bind: capability is required/);

  const wrongItem = await h.call("backlog_capability_read", { name: "repo", item: task.id }, ATLAS);
  assert.match(wrongItem.content[0].text, /backlog_capability_read: itemId is required/);

  const legacyItem = await h.call("backlog_capability_read", { name: "repo", item_id: task.id }, ATLAS);
  assert.match(legacyItem.content[0].text, /backlog_capability_read: itemId is required/);
});

test("wrong tool, unknown verb, unknown arg and missing arg each refuse with the fix", async () => {
  const { task } = h.seedReadyTask();

  const wrongTool = await h.call("backlog_capability_admin", {
    capability: "repo", verb: "checkout", itemId: task.id,
  }, ATLAS);
  assert.equal(wrongTool.details.reason, "rejected");
  assert.match(wrongTool.content[0].text, /repo: checkout is a prepare verb — call backlog_capability_prepare/);

  const unknownVerb = await h.call("backlog_capability_prepare", {
    capability: "repo", verb: "fetch", itemId: task.id,
  }, ATLAS);
  assert.match(unknownVerb.content[0].text, /repo: unknown verb "fetch" — declared verbs: bind, check, checkout, list, prune, read, remote_add/);

  const unknownArg = await h.call("backlog_capability_bind", {
    capability: "repo", verb: "bind", itemId: task.id, args: { remote: "/tmp/x", depth: 1 },
  }, ATLAS);
  assert.match(unknownArg.content[0].text, /repo: bind does not take "depth" — it takes remote, base, branch, force/);

  const missingArg = await h.call("backlog_capability_bind", {
    capability: "repo", verb: "bind", itemId: task.id, args: {},
  }, ATLAS);
  assert.match(missingArg.content[0].text, /repo: bind requires remote/);

  const ws = await h.call("backlog_capability_bind", {
    capability: "workspace", verb: "bind", itemId: task.id,
  }, ATLAS);
  assert.match(ws.content[0].text, /workspace: unknown verb "bind" — declared verbs: provision/);
});

test("gate order: class, toggle, ownership, then args", async () => {
  const { task } = h.seedReadyTask();
  h.store.capability.set("repo", { enabled: false });
  const off = await h.call("backlog_capability_prepare", {
    capability: "repo", verb: "checkout", itemId: task.id, args: { bogus: true },
  }, ATLAS);
  assert.match(off.content[0].text, /repo: capability is off/);

  h.store.capability.set("repo", { enabled: true });
  const notMine = await h.handle("backlog_capability_prepare", {
    capability: "repo", verb: "checkout", itemId: task.id, args: { bogus: true },
  }, WORKER, null, WORKER_ACCESS);
  assert.equal(notMine.details.reason, "not_owned");
  assert.match(notMine.content[0].text, new RegExp(`repo: ${task.id} is not assigned to you`));

  const plannerHidden = await h.handle("backlog_capability_bind", {
    capability: "repo", verb: "bind", itemId: task.id,
  }, ATLAS, null, PLANNER_ACCESS);
  assert.equal(plannerHidden.details.reason, "tool_not_granted");
  assert.match(plannerHidden.content[0].text, /not granted/);
});

test("workspace provision repairs a missing directory and is a no-op when present", async () => {
  h.store.capability.set("workspace", { enabled: false });
  const { story } = h.seedReadyTask();
  const task = h.store.task.create({
    storyId: story.id, title: "missing-dir", status: "ready", assigned: "atlas", assigneeHarness: "test",
  });
  h.store.capability.set("workspace", { enabled: true });
  assert.equal(h.store.workspace.get(task.id), null);

  const res = await h.call("backlog_capability_prepare", {
    capability: "workspace", verb: "provision", itemId: task.id,
  }, ATLAS);
  assert.equal(res.details.status, "ok");
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.state, "active");
  assert.equal(body.exists, true);
  assert.ok(body.path);
});

test("read verbs: list returns rows with disk truth, check reports without cloning, read returns the row", async () => {
  const { task } = h.seedReadyTask();
  h.store.repo.bind({ itemId: task.id, remote: `/tmp/winch-missing-${task.id}` });

  const listed = await h.call("backlog_capability_read", {
    name: "repo", verb: "list", args: { itemId: task.id },
  }, ATLAS);
  assert.equal(listed.details.status, "ok");
  const rows = JSON.parse(listed.content[0].text);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item_id, task.id);

  const checked = await h.call("backlog_capability_read", {
    name: "repo", verb: "check", itemId: task.id, args: { timeoutMs: 5000 },
  }, ATLAS);
  assert.equal(checked.details.status, "ok");
  const probe = JSON.parse(checked.content[0].text);
  assert.equal(probe.ok, false);
  assert.ok(probe.error);

  const row = await h.call("backlog_capability_read", {
    name: "repo", verb: "read", itemId: task.id,
  }, ATLAS);
  assert.equal(row.details.status, "ok");
  assert.equal(JSON.parse(row.content[0].text).declared, false);

  const wrong = await h.call("backlog_capability_read", {
    name: "repo", verb: "checkout", itemId: task.id,
  }, ATLAS);
  assert.match(wrong.content[0].text, /repo: checkout is a prepare verb — call backlog_capability_prepare/);
});

test("admin prune reports without deleting when dryRun", async () => {
  const { task } = h.seedReadyTask();
  h.store.repo.bind({ itemId: task.id, remote: `/tmp/winch-prune-${task.id}` });
  h.store.repo.drop(task.id);
  const res = await h.call("backlog_capability_admin", {
    capability: "repo", verb: "prune", args: { dryRun: true },
  }, ATLAS);
  assert.equal(res.details.status, "ok");
  const out = JSON.parse(res.content[0].text);
  assert.equal(out.dryRun, true);
  assert.equal(out.pruned.length, 1);
  assert.equal(h.store.repo.remoteList().length, 1, "dry run keeps the repo row");
});

test("constraint refusal precedes the capability toggle and ownership checks", async () => {
  const { task } = h.seedReadyTask();
  h.store.capability.set("repo", { enabled: false });
  const refused = await h.handle("backlog_capability_prepare", {
    capability: "repo", verb: "checkout", itemId: task.id, args: { force: true },
  }, WORKER, null, CONSTRAINED_ACCESS);
  assert.equal(refused.details.reason, "arg_value_not_allowed");
  h.store.capability.set("repo", { enabled: true });
  const stillRefused = await h.handle("backlog_capability_prepare", {
    capability: "repo", verb: "checkout", itemId: task.id, args: { force: true },
  }, WORKER, null, CONSTRAINED_ACCESS);
  assert.equal(stillRefused.details.reason, "arg_value_not_allowed", "denial happens before ownership");
});

test("ownership bypass only applies when the profile sets bypassOwnership", async () => {
  const { task } = h.seedReadyTask();
  const remote = h.store.repo.remoteAdd({ remote: `/tmp/winch-bypass-${task.id}` });
  const args = {
    capability: "repo", verb: "bind", itemId: task.id, args: { remote: remote.id },
  };
  const noBypass = await h.handle("backlog_capability_bind", args, WORKER, null, BIND_NO_BYPASS_ACCESS);
  assert.equal(noBypass.details.reason, "not_owned");
  const bypass = await h.handle("backlog_capability_bind", args, WORKER, null, BYPASS_ACCESS);
  assert.equal(bypass.details.status, "ok");
  assert.equal(JSON.parse(bypass.content[0].text).state, "bound");
});

test("capability adapter requires a runtime registry", () => {
  assert.throws(() => createCapabilityGrantAdapter(), /requires the runtime capability registry/);
  assert.throws(() => createCapabilityGrantAdapter({ capabilities: null }), /requires the runtime capability registry/);
});

test("capability adapter maps dispatch tools, classes and runtime extension verbs", () => {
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
  const adapter = createCapabilityGrantAdapter({ capabilities });
  assert.deepEqual(adapter.toolNames, Object.keys(CAPABILITY_TOOL_META));
  const readSpec = adapter.toolSpec("backlog_capability_read");
  assert.deepEqual(readSpec.selectorPath, ["name"]);
  assert.equal(readSpec.defaultEnvelopeAction, "read");
  const bindSpec = adapter.toolSpec("backlog_capability_bind");
  assert.deepEqual(bindSpec.selectorPath, ["capability"]);
  assert.equal(bindSpec.defaultEnvelopeAction, null);
  const repoActions = adapter.entities().find((entity) => entity.name === "repo").actions;
  const sync = repoActions.find((action) => action.name === "github_sync");
  assert.equal(sync.class, "prepare");
  assert.equal(adapter.admitsAction(readSpec, {}, sync), false);
  assert.equal(adapter.admitsAction(bindSpec, {}, sync), false);
});
