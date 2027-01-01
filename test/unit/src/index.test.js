import { test } from "node:test";
import assert from "node:assert/strict";
import * as root from "../../../src/index.js";
import { VERSION } from "../../../src/version.js";
import { depsResolved } from "../../../src/store/deps/policy.js";

test("root exports the public plugin surface and no internals", () => {
  assert.deepEqual(Object.keys(root).sort(), [
    "VERSION",
    "depsResolved",
  ]);
  assert.equal(root.VERSION, VERSION);
  assert.equal(root.depsResolved, depsResolved);
});
