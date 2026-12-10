// capability.test.js — the read a receiver makes after a wake names a
// capability. It reports the layer and never provisions one.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, ATLAS } from "./_harness.js";

let h;
beforeEach(() => { h = makeHarness("winch-cap-"); });
afterEach(() => h.teardown());

test("backlog_capability_read returns the layer path and state", async () => {
  const { task } = h.seedReadyTask();
  const res = await h.call("backlog_capability_read", { name: "workspace", itemId: task.id }, ATLAS);
  assert.equal(res.details.status, "ok");
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.name, "workspace");
  assert.equal(body.itemId, task.id);
  assert.equal(body.enabled, true);
  assert.equal(body.state, "active");
  assert.equal(body.path, h.store.workspace.get(task.id).path);
});

test("backlog_capability_read never provisions a missing layer", async () => {
  const { story } = h.seedReadyTask();
  h.store.capability.set("workspace", { enabled: false });
  const task = h.store.task.create({ storyId: story.id, title: "T-off" });
  h.store.capability.set("workspace", { enabled: true });

  const res = await h.call("backlog_capability_read", { name: "workspace", itemId: task.id }, ATLAS);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.state, null);
  assert.equal(body.path, null);
  assert.equal(h.store.workspace.get(task.id), null, "the read creates no row");
});

test("backlog_capability_read refuses an unknown item", async () => {
  const res = await h.call("backlog_capability_read", { name: "workspace", itemId: "TASK-nope" }, ATLAS);
  assert.equal(res.details.reason, "not_found");
});
