import test from "node:test";
import assert from "node:assert/strict";
import { parseBinaryVersion, compareVersions, engineProblems, describeEngines, validateEnginesSpec } from "../../../../src/capabilities/engines.js";

test("parseBinaryVersion takes the first x.y.z and rejects anything else", () => {
  assert.equal(parseBinaryVersion("git version 2.39.5 (Apple Git-143)"), "2.39.5");
  assert.equal(parseBinaryVersion("git version 2.51.0.windows.1"), "2.51.0");
  assert.equal(parseBinaryVersion("git version 2.39"), null, "two components cannot be compared");
  assert.equal(parseBinaryVersion("not a version"), null);
  assert.equal(parseBinaryVersion(null), null);
});

test("compareVersions orders numerically, not lexically", () => {
  assert.equal(compareVersions("2.9.0", "2.20.0"), -1, "9 < 20 as numbers");
  assert.equal(compareVersions("2.20.0", "2.20.0"), 0);
  assert.equal(compareVersions("3.0.0", "2.99.9"), 1);
  assert.equal(compareVersions("2.20", "2.20.0"), 0, "missing patch reads as 0");
});

test("engineProblems separates missing from too old, and passes hosts through", () => {
  const spec = { git: ">=2.20.0", gh: "*" };
  assert.deepEqual(engineProblems(spec, { probe: () => "git version 2.51.0" }), []);
  assert.deepEqual(
    engineProblems(spec, { probe: (bin) => (bin === "git" ? null : "present") }).map((p) => p.reason),
    ["missing"],
    "a no-version binary is checked for presence only",
  );
  assert.deepEqual(
    engineProblems(spec, { probe: (bin) => (bin === "git" ? "git version 2.15.1" : "present") }),
    [{ bin: "git", since: ">=2.20.0", have: "2.15.1", reason: "old" }],
  );
  assert.deepEqual(
    engineProblems(spec, { probe: (bin) => (bin === "git" ? "git version 2.19.9" : "present") }),
    [{ bin: "git", since: ">=2.20.0", have: "2.19.9", reason: "old" }],
  );
  assert.deepEqual(
    engineProblems({ git: ">=2.20.0" }, { probe: (bin) => (bin === "git" ? "no version here" : "present") }),
    [{ bin: "git", since: ">=2.20.0", have: null, reason: "missing" }],
    "present but unparsable reads as missing: reinstall is the fix",
  );
  assert.deepEqual(engineProblems(spec, { probe: () => "git version 2.20.0" }), [], "the floor itself passes");
});

test("describeEngines names the fix, not the internals", () => {
  assert.equal(
    describeEngines("repo", [{ bin: "git", since: null, have: null, reason: "missing" }]),
    "repo needs git on PATH — install it and run the command again",
  );
  assert.equal(
    describeEngines("repo", [{ bin: "git", since: ">=2.20.0", have: "2.15.1", reason: "old" }]),
    "repo needs git >=2.20.0 on PATH (found 2.15.1)",
  );
});

test("validateEnginesSpec accepts absence and engines-style entries", () => {
  assert.doesNotThrow(() => validateEnginesSpec(undefined, "workspace"));
  assert.doesNotThrow(() => validateEnginesSpec({ git: ">=2.20.0", gh: "*" }, "repo"));
});

test("validateEnginesSpec refuses a malformed declaration by name", () => {
  for (const bad of [42, null, ["git"], { git: 7 }, { git: ">=2.20" }, { "": "*" }]) {
    assert.throws(() => validateEnginesSpec(bad, "repo"), /capability "repo"/);
  }
});
