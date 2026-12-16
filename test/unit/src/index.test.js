import { test } from "node:test";
import assert from "node:assert/strict";
import * as root from "../../../src/index.js";
import { VERSION } from "../../../src/version.js";
import { attachArtifact, inferArtifactKind } from "../../../src/store/artifacts.js";
import { isHitlChild, openHitlChildren, hitlParents, closeHitlAndFreeParents } from "../../../src/hitl.js";
import { depsResolved } from "../../../src/store/deps/policy.js";

test("root exports the public plugin surface and no internals", () => {
  assert.deepEqual(Object.keys(root).sort(), [
    "VERSION",
    "attachArtifact",
    "closeHitlAndFreeParents",
    "depsResolved",
    "hitlParents",
    "inferArtifactKind",
    "isHitlChild",
    "openHitlChildren",
  ]);
  assert.equal(root.VERSION, VERSION);
  assert.equal(root.attachArtifact, attachArtifact);
  assert.equal(root.inferArtifactKind, inferArtifactKind);
  assert.equal(root.isHitlChild, isHitlChild);
  assert.equal(root.openHitlChildren, openHitlChildren);
  assert.equal(root.hitlParents, hitlParents);
  assert.equal(root.closeHitlAndFreeParents, closeHitlAndFreeParents);
  assert.equal(root.depsResolved, depsResolved);
});
