import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCalver } from "../../../scripts/check-calver.mjs";

const GOOD = "2026.12.19-beta.1";
const TODAY = "2026-12-19";

function check(overrides = {}) {
  return checkCalver({
    version: GOOD,
    pluginVersion: GOOD,
    coreDepVersion: GOOD,
    baseVersion: "2026.12.18-beta.1",
    today: TODAY,
    ...overrides,
  });
}

test("a valid today-dated beta passes with no failures", () => {
  assert.deepEqual(check(), []);
});

test("format violations fail on both packages", () => {
  assert.match(check({ version: "2026.12.x" }).join("\n"), /package.json version "2026\.12\.x" is not a valid CalVer/);
  assert.match(check({ pluginVersion: "beta" }).join("\n"), /plugin package.json version "beta" is not a valid CalVer/);
});

test("beta.0 is rejected — same-day rebuilds start at beta.1", () => {
  assert.match(check({ version: "2026.12.19-beta.0" }).join("\n"), /start at beta\.1/);
});

test("a date that is not a real calendar day is rejected", () => {
  assert.match(check({ version: "2026.2.31-beta.1" }).join("\n"), /not a real calendar date/);
});

test("a future-dated version is rejected", () => {
  assert.match(check({ version: "2026.12.20-beta.1" }).join("\n"), /in the future/);
});

test("version drift between core and plugin is rejected", () => {
  assert.match(check({ pluginVersion: "2026.12.18-beta.1" }).join("\n"), /version drift/);
});

test("the plugin's exact core dep pin must match the core version", () => {
  assert.match(
    check({ coreDepVersion: "2026.12.18-beta.1" }).join("\n"),
    /@igorjpimenta\/winch pinned to 2026\.12\.18-beta\.1, core is 2026\.12\.19-beta\.1/,
  );
});

test("moving backward relative to base is rejected", () => {
  assert.match(check({ baseVersion: "2026.12.20-beta.1" }).join("\n"), /moved backward/);
  assert.match(check({ baseVersion: "2026.12.19-beta.2" }).join("\n"), /moved backward/);
});

test("a changed version must carry UTC today as its date", () => {
  const failures = check({ today: "2026-12-20" });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /not UTC today/);
});

test("an unchanged version needs no same-day re-cut", () => {
  assert.deepEqual(check({ baseVersion: GOOD }), []);
});

test("a same-date beta bump over a past base is a future-dated re-cut and fails", () => {
  assert.match(check({ version: "2026.12.18-beta.3", pluginVersion: "2026.12.18-beta.3" }).join("\n"), /not UTC today/);
});

test("numeric comparison, not lexicographic: october ranks above september", () => {
  assert.match(
    check({ version: "2026.10.1-beta.1", pluginVersion: "2026.10.1-beta.1", baseVersion: "2026.9.9-beta.1" }).join("\n"),
    /not UTC today/,
  );
});
