import { test } from "node:test";
import assert from "node:assert/strict";
import * as facade from "../../../../src/profiles/index.js";
import * as common from "../../../../src/profiles/common.js";
import * as compile from "../../../../src/profiles/compile.js";
import * as lifecycle from "../../../../src/profiles/lifecycle.js";
import * as surface from "../../../../src/profiles/surface.js";

test("profiles public surface re-exports the module entry points", () => {
  assert.equal(facade.ProfileError, common.ProfileError);
  assert.equal(facade.defaultProfilesPath, common.defaultProfilesPath);
  assert.equal(facade.lastGoodPath, common.lastGoodPath);
  assert.equal(facade.resolveProfilesPath, common.resolveProfilesPath);
  assert.equal(facade.compileProfilesText, compile.compileProfilesText);
  assert.equal(facade.parseProfiles, compile.compileProfilesText);
  assert.equal(facade.compileProfiles, compile.compileProfilesText);
  assert.equal(facade.ProfilesManager, lifecycle.ProfilesManager);
  assert.equal(facade.createProfilesManager, lifecycle.createProfilesManager);
  assert.equal(facade.loadProfilesForCli, lifecycle.loadProfilesForCli);
  assert.equal(facade.createToolSurface, surface.createToolSurface);
});
