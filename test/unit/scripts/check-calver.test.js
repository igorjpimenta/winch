import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCalver } from "../../../scripts/check-calver.mjs";

const CORE = { file: "package.json", name: "@igorjpimenta/winch", version: "2026.12.19-beta.1", localDeps: [] };
const PLUGIN = {
  file: "plugins/server/github/winch/package.json",
  name: "@igorjpimenta/winch-github",
  version: "2026.12.19-beta.1",
  localDeps: [{ name: "@igorjpimenta/winch", specified: "2026.12.19-beta.1" }],
};
const ADAPTER = {
  file: "plugins/adapters/openclaw/winch/package.json",
  name: "@igorjpimenta/winch-openclaw",
  version: "2026.12.17-beta.1",
  localDeps: [],
};

function check(overrides = {}) {
  return checkCalver({
    packages: [CORE, PLUGIN, ADAPTER],
    base: {
      "package.json": "2026.12.18-beta.1",
      "plugins/server/github/winch/package.json": "2026.12.18-beta.1",
      "plugins/adapters/openclaw/winch/package.json": "2026.12.17-beta.1",
    },
    touched: ["package.json", "plugins/server/github/winch/package.json"],
    today: "2026-12-19",
    ...overrides,
  });
}

test("a valid train with an untouched lagging adapter holds", () => {
  assert.deepEqual(check(), []);
});

test("format violations are reported per package", () => {
  const failures = check({ packages: [CORE, { ...ADAPTER, version: "2026.12.x" }] });
  assert.match(failures.join("\n"), /plugins\/adapters\/openclaw\/winch\/package\.json version "2026\.12\.x" is not a valid CalVer/);
});

test("beta.0 is rejected — same-day rebuilds start at beta.1", () => {
  assert.match(check({ packages: [{ ...CORE, version: "2026.12.19-beta.0" }, PLUGIN] }).join("\n"), /start at beta\.1/);
});

test("a date that is not a real calendar day is rejected", () => {
  assert.match(check({ packages: [{ ...CORE, version: "2026.2.31-beta.1" }, PLUGIN] }).join("\n"), /not a real calendar date/);
});

test("a future-dated version is rejected", () => {
  assert.match(check({ packages: [{ ...CORE, version: "2026.12.20-beta.1" }, PLUGIN] }).join("\n"), /in the future/);
});

test("a touched package whose version changed must carry UTC today", () => {
  const failures = check({ today: "2026-12-20" });
  assert.equal(failures.length, 2);
  assert.match(failures.join("\n"), /changed to 2026\.12\.19-beta\.1 but its date is not UTC today/);
});

test("a package untouched by the PR may not move at all", () => {
  assert.match(check({ packages: [CORE, PLUGIN, { ...ADAPTER, version: "2026.12.18-beta.1" }] }).join("\n"), /is untouched by the PR but its version moved/);
});

test("a touched package with an unchanged version needs no same-day re-cut", () => {
  assert.deepEqual(
    check({
      today: "2026-12-20",
      packages: [
        { ...CORE, version: "2026.12.18-beta.1" },
        { ...PLUGIN, version: "2026.12.18-beta.1", localDeps: [{ name: "@igorjpimenta/winch", specified: "2026.12.18-beta.1" }] },
      ],
    }),
    [],
  );
});

test("moving backward relative to base is rejected", () => {
  assert.match(
    check({ base: { "package.json": "2026.12.20-beta.1" }, packages: [CORE, PLUGIN] }).join("\n"),
    /moved backward/,
  );
  assert.match(
    check({ base: { "package.json": "2026.12.19-beta.2" }, packages: [CORE, PLUGIN] }).join("\n"),
    /moved backward/,
  );
});

test("numeric comparison, not lexicographic: october ranks above september", () => {
  const failures = check({
    packages: [CORE, PLUGIN, { file: "package2.json", version: "2026.10.1-beta.1", coreDep: null }],
    base: {
      "package.json": "2026.12.18-beta.1",
      "plugins/server/github/winch/package.json": "2026.12.18-beta.1",
      "package2.json": "2026.9.9-beta.1",
    },
    touched: ["package.json", "plugins/server/github/winch/package.json", "package2.json"],
  });
  assert.match(failures.join("\n"), /not UTC today/);
  assert.equal(failures.filter((f) => /backward/.test(f)).length, 0);
});

test("a dependency pinned to another repo package's version drifts", () => {
  assert.match(
    check({ packages: [CORE, { ...PLUGIN, localDeps: [{ name: "@igorjpimenta/winch", specified: "2026.12.18-beta.1" }] }] }).join("\n"),
    /@igorjpimenta\/winch pinned to 2026\.12\.18-beta\.1, @igorjpimenta\/winch is 2026\.12\.19-beta\.1/,
  );
});

test("cross-package pins are checked in every direction, not just toward the core", () => {
  const adapter = {
    ...ADAPTER,
    version: "2026.12.19-beta.1",
    localDeps: [{ name: "@igorjpimenta/winch-github", specified: "2026.12.17-beta.1" }],
  };
  assert.match(
    check({ packages: [CORE, PLUGIN, adapter] }).join("\n"),
    /@igorjpimenta\/winch-github pinned to 2026\.12\.17-beta\.1, @igorjpimenta\/winch-github is 2026\.12\.19-beta\.1/,
  );
});

test("a same-day rebuild must increment the beta by exactly one", () => {
  const plugin = { ...PLUGIN, version: "2026.12.19-beta.1", localDeps: [{ name: "@igorjpimenta/winch", specified: "2026.12.19-beta.2" }] };
  const state = {
    today: "2026-12-19",
    base: { "package.json": "2026.12.19-beta.1", "plugins/server/github/winch/package.json": "2026.12.19-beta.1" },
    packages: [{ ...CORE, version: "2026.12.19-beta.2" }, plugin],
  };
  assert.deepEqual(check(state), []);
  assert.match(
    check({ ...state, packages: [{ ...CORE, version: "2026.12.19-beta.3" }, plugin] }).join("\n"),
    /skipped a beta number: 2026\.12\.19-beta\.1 -> 2026\.12\.19-beta\.3/,
  );
});

test("a new day's train restarts at beta.1", () => {
  const state = {
    today: "2026-12-20",
    base: { "package.json": "2026.12.19-beta.3", "plugins/server/github/winch/package.json": "2026.12.19-beta.1" },
    packages: [{ ...CORE, version: "2026.12.20-beta.1" }, { ...PLUGIN, version: "2026.12.19-beta.1", localDeps: [{ name: "@igorjpimenta/winch", specified: "2026.12.20-beta.1" }] }],
  };
  assert.deepEqual(check(state), []);
  assert.match(
    check({ ...state, packages: [{ ...CORE, version: "2026.12.20-beta.2" }, { ...PLUGIN, version: "2026.12.19-beta.1" }] }).join("\n"),
    /starts a new day at -beta\.2/,
  );
});

test("a stable cut may open the new day without a beta suffix", () => {
  assert.deepEqual(
    check({
      today: "2026-12-20",
      base: { "package.json": "2026.12.19-beta.3", "plugins/server/github/winch/package.json": "2026.12.19-beta.1" },
      packages: [{ ...CORE, version: "2026.12.20" }, { ...PLUGIN, version: "2026.12.19-beta.1", localDeps: [{ name: "@igorjpimenta/winch", specified: "2026.12.20" }] }],
    }),
    [],
  );
});
