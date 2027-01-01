import { test } from "node:test";
import assert from "node:assert/strict";
import * as facade from "../../../../src/permissions/index.js";
import * as common from "../../../../src/permissions/common.js";
import * as compile from "../../../../src/permissions/compile.js";
import * as lifecycle from "../../../../src/permissions/lifecycle.js";
import * as surface from "../../../../src/permissions/surface.js";

test("profiles public surface re-exports the module entry points", () => {
  assert.equal(facade.PermissionsError, common.PermissionsError);
  assert.equal(facade.defaultPermissionsPath, common.defaultPermissionsPath);
  assert.equal(facade.lastGoodPath, common.lastGoodPath);
  assert.equal(facade.resolvePermissionsPath, common.resolvePermissionsPath);
  assert.equal(facade.compilePermissionsText, compile.compilePermissionsText);
  assert.equal(facade.parsePermissions, compile.compilePermissionsText);
  assert.equal(facade.compilePermissions, compile.compilePermissionsText);
  assert.equal(facade.PermissionsManager, lifecycle.PermissionsManager);
  assert.equal(facade.createPermissionsManager, lifecycle.createPermissionsManager);
  assert.equal(facade.loadPermissionsForCli, lifecycle.loadPermissionsForCli);
  assert.equal(facade.createToolSurface, surface.createToolSurface);
});
