import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, ATLAS } from "./_harness.js";

let h;
beforeEach(() => { h = makeHarness("winch-cap-"); });
afterEach(() => h.teardown());

test("backlog_capability_list names what the deployment implements and whether it is on", async () => {
  const res = await h.call("backlog_capability_list", {}, ATLAS);
  assert.equal(res.details.status, "ok");
  assert.deepEqual(JSON.parse(res.content[0].text), [{ name: "repo", enabled: true }, { name: "workspace", enabled: true }]);

  h.store.capability.set("workspace", { enabled: false });
  const off = await h.call("backlog_capability_list", {}, ATLAS);
  assert.deepEqual(JSON.parse(off.content[0].text), [{ name: "repo", enabled: false }, { name: "workspace", enabled: false }]);
});

test("backlog_capability_list hides a stale row for an unimplemented name", async () => {
  h.store.db.prepare("INSERT INTO capabilities(name, enabled, config_json, updated_at) VALUES ('ghost', 1, '{}', 1)").run();
  const res = await h.call("backlog_capability_list", {}, ATLAS);
  assert.deepEqual(JSON.parse(res.content[0].text), [{ name: "repo", enabled: true }, { name: "workspace", enabled: true }]);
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
