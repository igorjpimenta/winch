// The item's capability list: enabled names that apply to its kind, plus any
// layer that is live for it.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CAPABILITIES, loadCapabilityFacts } from "../../../../src/capabilities/index.js";
import { makeStore, seedHierarchy } from "../store/_helpers.js";

test("a task lists workspace; a story and an epic do not", (t) => {
  const store = makeStore(t);
  const { epic, story, task } = seedHierarchy(store);

  assert.deepEqual(task.capabilities, ["workspace"]);
  assert.deepEqual(story.capabilities, []);
  assert.deepEqual(epic.capabilities, []);
});

test("a draining layer stays listed while the capability is off", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  store.capability.set("workspace", { enabled: false });
  assert.equal(store.workspace.get(task.id).state, "draining");
  assert.deepEqual(store.item.get(task.id).capabilities, ["workspace"]);
});

test("a task with no layer and the capability off lists nothing", (t) => {
  const store = makeStore(t);
  store.capability.set("workspace", { enabled: false });
  const { story } = seedHierarchy(store);
  const task = store.task.create({ storyId: story.id, title: "off" });

  assert.deepEqual(store.item.get(task.id).capabilities, []);
});

test("an enabled row for a name no module implements is not announced", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  store.db.prepare("INSERT INTO capabilities(name, enabled, config_json, updated_at) VALUES ('ghost', 1, '{}', 1)").run();

  assert.deepEqual(store.item.get(task.id).capabilities, ["workspace"]);
});

test("tags are requirements; capabilities are what the item can use", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  store.task.update(task.id, { tags: ["gpu"] });
  const row = store.item.get(task.id);
  assert.deepEqual(row.tags, ["gpu"]);
  assert.deepEqual(row.capabilities, ["workspace"]);
});

test("each capability's facts come from its capability.json", () => {
  assert.deepEqual(CAPABILITIES.repo.meta.engines, { git: ">=2.20.0" });
  assert.deepEqual(CAPABILITIES.repo.meta.requires, ["workspace"]);
  assert.equal(CAPABILITIES.repo.meta.lazy, true);
  assert.equal(CAPABILITIES.workspace.meta.summary.startsWith("a directory of its own"), true);
  assert.equal(CAPABILITIES.workspace.meta.engines, undefined, "a capability without engines declares none");
  assert.deepEqual(CAPABILITIES.repo.meta.satisfiedStates, ["ready"], "satisfaction is the layer's call, not the manifest's");
});

test("the loader refuses an unknown field, a name mismatch, a bad shape and a bad engine spec", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-capability-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const load = (json) => {
    writeFileSync(path.join(dir, "capability.json"), json);
    return loadCapabilityFacts(new URL(`file://${dir}/`), "probe");
  };
  assert.throws(() => load('{ "name": "probe", "kinds": [] }'), /unknown field "name"/);
  assert.throws(() => load('{ "kinds": [], "verb": {} }'), /unknown field "verb"/);
  assert.throws(() => load('{ "kinds": "task" }'), /kinds must be a list/);
  assert.throws(() => load('{ "kinds": [1] }'), /kinds must contain non-empty strings/);
  assert.throws(() => load('{ "kinds": [], "requires": [{}] }'), /requires must contain non-empty strings/);
  assert.throws(() => load('{ "kinds": [], "summary": 123 }'), /summary must be a non-empty string/);
  assert.throws(() => load('{ "kinds": [], "satisfiedBy": [] }'), /satisfiedBy must be a non-empty string/);
  assert.throws(() => load('{ "kinds": [], "engines": { "git": ">=2.20" } }'), /malformed engine "git"/);
  assert.throws(() => load(''), /unexpected token/);
});

test("every capability folder has a CAPABILITIES entry and module schema exports", () => {
  const capabilitiesDir = path.resolve(import.meta.dirname, "../../../../src/capabilities");
  const folders = readdirSync(capabilitiesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(folders, Object.keys(CAPABILITIES).sort());
  for (const name of folders) {
    const dir = path.join(capabilitiesDir, name);
    assert.equal(existsSync(path.join(dir, "capability.json")), true, `${name}: missing capability.json`);
    const capability = CAPABILITIES[name];
    for (const field of ["layer", "itemKey", "states", "satisfied", "verbs"]) {
      assert.notEqual(capability[field], undefined, `${name}: missing ${field} export`);
    }
    assert.deepEqual(capability.meta.liveStates, capability.states, `${name}: liveStates derives from states`);
    assert.deepEqual(capability.meta.satisfiedStates, capability.satisfied, `${name}: satisfiedStates derives from satisfied`);
  }
});
