import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { VERSION } from "../../../../../../../plugins/server/tui/winch/src/version.ts";

test("the reported version is the package version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../../../../../../plugins/server/tui/winch/package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
});
