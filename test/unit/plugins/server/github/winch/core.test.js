import { test } from "node:test";
import assert from "node:assert/strict";
import * as core from "../../../../../../plugins/server/github/winch/core.js";
import * as root from "../../../../../../src/index.js";

test("core exports the public root surface for the plugin", () => {
  assert.deepEqual(Object.keys(core).sort(), [
    "VERSION",
    "attachArtifact",
    "closeHitlAndFreeParents",
    "depsResolved",
    "hitlParents",
    "inferArtifactKind",
    "isHitlChild",
    "openHitlChildren",
  ]);
  assert.equal(core.VERSION, root.VERSION);
  for (const name of [
    "attachArtifact",
    "inferArtifactKind",
    "isHitlChild",
    "openHitlChildren",
    "hitlParents",
    "closeHitlAndFreeParents",
    "depsResolved",
  ]) {
    assert.equal(core[name], root[name]);
  }
});
