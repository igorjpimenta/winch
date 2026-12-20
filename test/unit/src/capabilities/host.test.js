import test from "node:test";
import assert from "node:assert/strict";
import { parseBinaryVersion, compareVersions, hostProblems, describeHost, validateHostSpec } from "../../../../src/capabilities/host.js";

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

test("hostProblems separates missing from too old, and passes hosts through", () => {
  const spec = [{ bin: "git", since: "2.20.0" }, { bin: "gh" }];
  assert.deepEqual(hostProblems(spec, { probe: () => "git version 2.51.0" }), []);
  assert.deepEqual(
    hostProblems(spec, { probe: (bin) => (bin === "git" ? null : "present") }).map((p) => p.reason),
    ["missing"],
    "a no-version binary is checked for presence only",
  );
  assert.deepEqual(
    hostProblems(spec, { probe: (bin) => (bin === "git" ? "git version 2.15.1" : "present") }),
    [{ bin: "git", since: "2.20.0", have: "2.15.1", reason: "old" }],
  );
  assert.deepEqual(
    hostProblems(spec, { probe: (bin) => (bin === "git" ? "git version 2.19.9" : "present") }),
    [{ bin: "git", since: "2.20.0", have: "2.19.9", reason: "old" }],
  );
  assert.deepEqual(
    hostProblems(spec, { probe: (bin) => (bin === "git" ? "no version here" : "present") }),
    [{ bin: "git", since: "2.20.0", have: null, reason: "missing" }],
    "present but unparsable reads as missing: reinstall is the fix",
  );
  assert.deepEqual(hostProblems(spec, { probe: () => "git version 2.20.0" }), [], "the floor itself passes");
});

test("describeHost names the fix, not the internals", () => {
  assert.equal(
    describeHost("repo", [{ bin: "git", since: "2.20.0", have: null, reason: "missing" }]),
    "repo needs git on PATH — install it and run the command again",
  );
  assert.equal(
    describeHost("repo", [{ bin: "git", since: "2.20.0", have: "2.15.1", reason: "old" }]),
    "repo needs git >= 2.20.0 on PATH (found 2.15.1)",
  );
});

test("validateHostSpec accepts absence and well-formed entries", () => {
  assert.doesNotThrow(() => validateHostSpec(undefined, "workspace"));
  assert.doesNotThrow(() => validateHostSpec([{ bin: "git", since: "2.20.0" }, { bin: "docker" }], "repo"));
});

test("validateHostSpec refuses a malformed declaration by name", () => {
  for (const bad of [42, [{ since: "2.20.0" }], [{ bin: "" }], [{ bin: 7 }], [{ bin: "git", since: "2.20" }]]) {
    assert.throws(() => validateHostSpec(bad, "repo"), /capability "repo"/);
  }
});
