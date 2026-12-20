// The capability registry: a toggle and its settings per capability, with a
// known capability's missing row reading as on.

import test from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy, tempDb } from "./_helpers.js";
import { createStore } from "../../../../src/store/index.js";

test("a known capability with no row reads as on; an unknown name is never on", (t) => {
  const store = makeStore(t);
  store.db.prepare("DELETE FROM capabilities").run();

  assert.equal(store.capability.get("workspace"), null);
  assert.equal(store.capability.enabled("workspace"), true, "a known capability defaults on");
  assert.equal(store.capability.get("not-installed"), null);
  assert.equal(store.capability.enabled("not-installed"), false, "no module, no capability");
});

test("the seed row is workspace, enabled, with empty config", (t) => {
  const store = makeStore(t);
  const row = store.capability.get("workspace");

  assert.equal(row.enabled, true);
  assert.equal(row.known, true);
  assert.deepEqual(row.config, {});
  assert.deepEqual(store.capability.names(), ["repo", "workspace"]);
  assert.deepEqual(store.capability.list().map((r) => r.name), ["repo", "workspace"]);
});

test("set persists the toggle and the settings", (t) => {
  const store = makeStore(t);
  store.capability.set("workspace", { enabled: false, config: { root: "/tmp/winch-root" } });

  const row = store.capability.get("workspace");
  assert.equal(row.enabled, false);
  assert.deepEqual(row.config, { root: "/tmp/winch-root" });
  assert.deepEqual(store.capability.names(), []);
});

test("set refuses a name no module implements", (t) => {
  const store = makeStore(t);
  assert.throws(() => store.capability.set("workpsace", { enabled: true }), /unknown capability: workpsace/);
  assert.equal(store.capability.get("workpsace"), null, "nothing was written");
});

test("set validates the capability's config before writing", (t) => {
  const store = makeStore(t);
  assert.throws(() => store.capability.set("workspace", { config: { root: "relative" } }), /must be absolute/);
  assert.throws(() => store.capability.set("workspace", { config: { rooot: "/tmp" } }), /unknown config key: rooot/);
  assert.throws(() => store.capability.set("workspace", { config: { root: 5 } }), /must be a non-empty string/);
  assert.deepEqual(store.capability.get("workspace").config, {}, "refusals leave the row untouched");
});

test("a stale row for an unimplemented name is hidden instead of honored", (t) => {
  const store = makeStore(t);
  store.db.prepare("INSERT INTO capabilities(name, enabled, config_json, updated_at) VALUES ('ghost', 1, '{}', 1)").run();

  assert.deepEqual(store.capability.names(), ["repo", "workspace"], "names() only lists what this build implements");
  assert.equal(store.capability.enabled("ghost"), false);
  assert.equal(store.capability.list().find((r) => r.name === "ghost").known, false, "the operator can still see it");
});

test("set never creates a layer row", (t) => {
  const store = makeStore(t);
  store.capability.set("workspace", { enabled: false });
  const { story } = seedHierarchy(store);
  const task = store.task.create({ storyId: story.id, title: "created while off" });

  store.capability.set("workspace", { enabled: true });
  assert.equal(store.workspace.get(task.id), null, "enabling only revives what was already running");
});

test("read reports the toggle and a layerless item without provisioning it", (t) => {
  const store = makeStore(t);
  store.capability.set("workspace", { enabled: false });
  const { story } = seedHierarchy(store);
  const task = store.task.create({ storyId: story.id, title: "T-read" });
  store.capability.set("workspace", { enabled: true });

  assert.deepEqual(store.capability.read("workspace", task.id), {
    name: "workspace",
    itemId: task.id,
    declared: false,
    applies: true,
    enabled: true,
    satisfied: false,
    data: { state: null, path: null, since: null, exists: false },
  });
  assert.equal(store.workspace.get(task.id), null, "a read creates no row");
});

test("read refuses an unknown capability and an unknown item", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.equal(store.capability.read("workpsace", task.id), null);
  assert.equal(store.capability.read("workspace", "ITM-nope"), null);
});

test("read applies the capability's kinds: a story is never offered workspace", (t) => {
  const store = makeStore(t);
  const { story } = seedHierarchy(store);

  assert.deepEqual(store.capability.read("workspace", story.id), {
    name: "workspace",
    itemId: story.id,
    declared: false,
    applies: false,
    enabled: false,
    satisfied: false,
    data: {},
  });
});

test("provision repairs a layer the item is missing, only while the capability is on", (t) => {
  const store = makeStore(t);
  store.capability.set("workspace", { enabled: false });
  const { story } = seedHierarchy(store);
  const task = store.task.create({ storyId: story.id, title: "born off" });

  assert.throws(() => store.capability.provision("workspace", task.id), /workspace is off/);
  store.capability.set("workspace", { enabled: true });

  const row = store.capability.provision("workspace", task.id);
  assert.equal(row.state, "active");
  assert.equal(row.item_id, task.id);

  assert.throws(() => store.capability.provision("workspace", "ITM-nope"), /item not found/);
  assert.throws(() => store.capability.provision("workpsace", task.id), /unknown capability/);
});

test("enabling repo refuses a host without git and writes nothing", (t) => {
  const store = createStore({ dbPath: tempDb().dbPath, engineProbe: () => null });
  const before = store.capability.get("repo");

  assert.throws(() => store.capability.set("repo", { enabled: true }), /repo needs git on PATH/);
  const after = store.capability.get("repo");
  assert.equal(after.enabled, before.enabled, "a refused enable leaves the seeded row untouched");
  assert.equal(after.updated_at, before.updated_at);
  store.close();
});

test("enabling repo refuses a git below the declared floor", (t) => {
  const store = createStore({ dbPath: tempDb().dbPath, engineProbe: () => "git version 2.15.1" });

  assert.throws(() => store.capability.set("repo", { enabled: true }), /repo needs git >=2\.20\.0 on PATH \(found 2\.15\.1\)/);
  store.close();
});

test("list reports each declared host dependency and its state", (t) => {
  const store = createStore({ dbPath: tempDb().dbPath, engineProbe: () => "git version 2.51.0.windows.1" });

  const repoRow = store.capability.list().find((r) => r.name === "repo");
  assert.deepEqual(repoRow.engines, [{ bin: "git", since: ">=2.20.0", ok: true }]);
  assert.deepEqual(store.capability.list().find((r) => r.name === "workspace").engines, [],
    "capabilities without a host spec show an empty list");
  store.close();
});

test("list surfaces a capability whose binary vanished after enabling", (t) => {
  const store = createStore({ dbPath: tempDb().dbPath, engineProbe: () => "git version 2.51.0" });
  store.capability.set("repo", { enabled: true });

  const vanished = createStore({ dbPath: store.dbPath, engineProbe: () => null });
  const repoRow = vanished.capability.list().find((r) => r.name === "repo");
  assert.equal(repoRow.enabled, true, "the toggle is still on");
  assert.deepEqual(repoRow.engines, [{ bin: "git", since: ">=2.20.0", ok: false, reason: "missing", have: null }]);
  store.close();
  vanished.close();
});
