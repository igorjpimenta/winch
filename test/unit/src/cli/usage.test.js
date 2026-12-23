import { test } from "node:test";
import assert from "node:assert/strict";
import { USAGE } from "../../../../src/cli/usage.js";

test("usage lists every shipped command under its umbrella", () => {
  assert.match(USAGE, /^usage: winch <command>/);
  for (const line of [
    "serve --mcp stdio|http",
    "watch",
    "webhook serve",
    "capability list",
    "capability set <name>",
    "capability provision <name> --item ID",
    "capability repo bind",
    "capability repo remote list",
    "tui [--url URL]",
    "plugins <namespace> <subcommand>",
  ]) {
    assert.ok(USAGE.includes(line), `usage should mention ${line}`);
  }
});

test("usage has no top-level repo command", () => {
  assert.doesNotMatch(USAGE, /^\s{2}repo /m);
  assert.match(USAGE, /^\s{2}capability repo /m);
});
