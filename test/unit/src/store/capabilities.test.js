// The capability registry: a toggle and its settings per capability, with a
// missing row reading as on.

import test from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy } from "./_helpers.js";

test("a missing row reads as on", (t) => {
  const store = makeStore(t);
  assert.equal(store.capability.get("not-installed"), null);
  assert.equal(store.capability.enabled("not-installed"), true);
});

test("the seed row is workspace, enabled, with empty config", (t) => {
  const store = makeStore(t);
  const row = store.capability.get("workspace");

  assert.equal(row.enabled, true);
  assert.deepEqual(row.config, {});
  assert.deepEqual(store.capability.names(), ["workspace"]);
  assert.deepEqual(store.capability.list().map((r) => r.name), ["workspace"]);
});

test("set persists the toggle and the settings", (t) => {
  const store = makeStore(t);
  store.capability.set("workspace", { enabled: false, config: { root: "/tmp/winch-root" } });

  const row = store.capability.get("workspace");
  assert.equal(row.enabled, false);
  assert.deepEqual(row.config, { root: "/tmp/winch-root" });
  assert.deepEqual(store.capability.names(), []);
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
    enabled: true,
    state: null,
    path: null,
  });
  assert.equal(store.workspace.get(task.id), null, "a read creates no row");
});
