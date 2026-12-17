import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { VERSION } from "../../../../../packages/winch-tui/src/version.ts";

test("the reported version is the package version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../../../../packages/winch-tui/package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
});
