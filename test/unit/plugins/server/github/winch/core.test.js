import { test } from "node:test";
import assert from "node:assert/strict";
import * as core from "../../../../../../plugins/server/github/winch/core.js";
import * as root from "../../../../../../src/index.js";

test("core exports the public root surface for the plugin", () => {
  assert.deepEqual(Object.keys(core).sort(), [
    "VERSION",
    "depsResolved",
  ]);
  assert.equal(core.VERSION, root.VERSION);
  for (const name of ["VERSION", "depsResolved"]) {
    assert.equal(core[name], root[name]);
  }
});
