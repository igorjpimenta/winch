import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import config from "../../../../../../plugins/server/github/winch/drizzle.config.js";

const pluginDir = path.resolve(import.meta.dirname, "../../../../../../plugins/server/github/winch");

test("drizzle config points at the plugin schema and migrations folder", () => {
  assert.equal(config.dialect, "sqlite");
  assert.equal(config.schema, "./schema.js");
  assert.equal(config.out, "./.migrations");
  assert.ok(existsSync(path.resolve(pluginDir, config.schema)));
  assert.ok(existsSync(path.resolve(pluginDir, config.out)));
});
