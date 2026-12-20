import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CAPABILITIES, loadCapabilityFacts } from "../../../../src/capabilities/index.js";

test("each capability's facts come from its capability.json", () => {
  assert.deepEqual(CAPABILITIES.repo.meta.engines, { git: ">=2.20.0" });
  assert.deepEqual(CAPABILITIES.repo.meta.requires, ["workspace"]);
  assert.equal(CAPABILITIES.repo.meta.lazy, true);
  assert.equal(CAPABILITIES.workspace.meta.summary.startsWith("a directory of its own"), true);
  assert.equal(CAPABILITIES.workspace.meta.engines, undefined, "a capability without engines declares none");
  assert.deepEqual(CAPABILITIES.repo.meta.satisfiedStates, ["ready"], "satisfaction is the layer's call, not the manifest's");
});

test("the loader refuses an unknown field, a name mismatch, a bad shape and a bad engine spec", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-capability-manifest-"));
  const load = (json) => {
    writeFileSync(path.join(dir, "capability.json"), json);
    return loadCapabilityFacts(new URL(`file://${dir}/`), "probe");
  };
  assert.throws(() => load('{ "name": "probe", "kinds": [] }'), /unknown field "name"/);
  assert.throws(() => load('{ "kinds": [], "verb": {} }'), /unknown field "verb"/);
  assert.throws(() => load('{ "kinds": "task" }'), /kinds must be a list/);
  assert.throws(() => load('{ "kinds": [], "engines": { "git": ">=2.20" } }'), /malformed engine "git"/);
  assert.throws(() => load(''), /unexpected token/);
});
