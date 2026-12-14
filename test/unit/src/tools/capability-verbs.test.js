import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { makeHarness, ATLAS, WORKER } from "./_harness.js";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";

let h;
beforeEach(() => { h = makeHarness("winch-cap-verbs-"); });
afterEach(() => h.teardown());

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

test("bind admits only registered keys; admin admits raw URLs and remote_add", async () => {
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

  // The admin tool is the one that accepts a raw URL for bind.
  const other = h.seedReadyTask().task;
  const adminBind = await h.call("backlog_capability_admin", {
    capability: "repo", verb: "bind", itemId: other.id, args: { remote: `/tmp/winch-admin-bind-${other.id}` },
  }, ATLAS);
  assert.equal(adminBind.details.status, "ok");
  assert.equal(JSON.parse(adminBind.content[0].text).state, "bound");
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
  const notMine = await h.call("backlog_capability_prepare", {
    capability: "repo", verb: "checkout", itemId: task.id, args: { bogus: true },
  }, WORKER);
  assert.equal(notMine.details.reason, "not_owned");
  assert.match(notMine.content[0].text, new RegExp(`repo: ${task.id} is not assigned to you`));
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
