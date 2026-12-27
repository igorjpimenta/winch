// doctor.test.js — fault-tolerant diagnostics and opt-in exact-pin repair.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runDoctor } from "../../../../src/plugins/doctor.js";
import { CORE_VERSION, tempHome, writePlugin } from "./_helpers.js";

function pluginCheck(result, spec) {
  return result.checks.find((c) => c.kind === "plugin" && c.spec === spec);
}

function fakeInstaller({ home, spec, calls }) {
  return async (cmd, args) => {
    calls.push([cmd, args]);
    // Simulate npm install --prefix <winch> <spec>@<version>.
    const target = args[args.length - 1];
    const prefix = args[args.indexOf("--prefix") + 1];
    assert.equal(prefix, path.join(home, ".winch"));
    assert.equal(target, `${spec}@${CORE_VERSION}`);
    const pkgDir = path.join(prefix, "node_modules", ...spec.split("/"));
    const { mkdirSync } = await import("node:fs");
    mkdirSync(pkgDir, { recursive: true });
    writePlugin(home, { spec });
    return { stdout: "", stderr: "" };
  };
}

test("absent manifest is ok and opens nothing", async (t) => {
  const { home } = tempHome(t);
  const result = await runDoctor({ home, coreVersion: CORE_VERSION });
  assert.equal(result.ok, true);
  assert.equal(result.coreVersion, CORE_VERSION);
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].status, "ok");
  assert.equal(result.checks[0].exists, false);
});

test("a valid package reports ok with static exported and core dependency versions", async (t) => {
  const { home } = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(home);
  const result = await runDoctor({ home, coreVersion: CORE_VERSION });
  assert.equal(result.ok, true);
  const check = pluginCheck(result, "@x/plugin");
  assert.equal(check.status, "ok");
  assert.equal(check.installedVersion, CORE_VERSION);
  assert.equal(check.exportedVersion, CORE_VERSION);
  assert.equal(check.coreDependencyVersion, CORE_VERSION);
});

test("malformed manifest reports the failure and --fix installs nothing", async (t) => {
  const { home } = tempHome(t, { rawManifest: '{not json' });
  let calls = 0;
  const result = await runDoctor({
    home,
    coreVersion: CORE_VERSION,
    fix: true,
    execFileImpl: async () => { calls++; },
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.deepEqual(result.fixed, []);
  assert.equal(result.unresolved[0].kind, "manifest");
  assert.equal(result.checks[0].status, "invalid");
});

test("--fix installs missing and mismatched packages at the exact pin without editing the manifest", async (t) => {
  const spec = "@x/plugin";
  const { home, winchDir } = tempHome(t, { manifest: { plugins: { [spec]: CORE_VERSION } } });
  const manifestPath = path.join(winchDir, "plugins.json");
  const before = readFileSync(manifestPath, "utf8");
  const calls = [];
  const execFileImpl = fakeInstaller({ home, spec, calls });
  const result = await runDoctor({ home, coreVersion: CORE_VERSION, fix: true, execFileImpl });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.fixed, [spec]);
  assert.deepEqual(result.unresolved, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "npm");
  assert.deepEqual(calls[0][1], [
    "install",
    "--prefix", path.join(home, ".winch"),
    "--no-save",
    "--package-lock=false",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    `${spec}@${CORE_VERSION}`,
  ]);
  assert.equal(readFileSync(manifestPath, "utf8"), before);
});

test("version mismatch is version-mismatch; failed install leaves it unresolved with diagnostics", async (t) => {
  const spec = "@x/plugin";
  const { home } = tempHome(t, { manifest: { plugins: { [spec]: CORE_VERSION } } });
  writePlugin(home, { version: "2026.12.15-beta.1", exportedVersion: "2026.12.15-beta.1" });
  const plain = await runDoctor({ home, coreVersion: CORE_VERSION });
  assert.equal(plain.ok, false);
  assert.equal(pluginCheck(plain, spec).status, "version-mismatch");

  const failed = await runDoctor({
    home,
    coreVersion: CORE_VERSION,
    fix: true,
    execFileImpl: async () => { const err = new Error("install failed"); err.stderr = "E404 @x/plugin"; throw err; },
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.fixed, []);
  assert.equal(failed.unresolved.length, 1);
  assert.match(failed.unresolved[0].installError, /E404/);
});

test("--fix re-reads after install and reports a still-mismatched version unresolved", async (t) => {
  const spec = "@x/plugin";
  const { home } = tempHome(t, { manifest: { plugins: { [spec]: CORE_VERSION } } });
  const result = await runDoctor({
    home,
    coreVersion: CORE_VERSION,
    fix: true,
    execFileImpl: async () => {
      writePlugin(home, { spec, version: "2026.12.15-beta.1", exportedVersion: "2026.12.15-beta.1" });
    },
  });
  assert.equal(result.ok, false);
  assert.equal(pluginCheck(result, spec).status, "version-mismatch");
  assert.equal(result.unresolved.length, 1);
});

test("absolute-path plugins report manual-path and are never installed", async (t) => {
  const dir = path.join(t.name.replace(/[^a-z0-9]/gi, "-"), "abs");
  // Make the absolute path under the temp home root to keep cleanup simple.
  const { root, home } = tempHome(t, { manifest: { plugins: {} } });
  const absolute = path.join(root, "local-plugin");
  writePlugin(home, { spec: "local-plugin", absoluteDir: absolute });
  writeFileSync(path.join(home, ".winch", "plugins.json"), JSON.stringify({
    plugins: { [absolute]: CORE_VERSION },
  }));
  let calls = 0;
  const ok = await runDoctor({ home, coreVersion: CORE_VERSION, fix: true, execFileImpl: async () => { calls++; } });
  assert.equal(ok.ok, true);
  assert.equal(pluginCheck(ok, absolute).status, "manual-path");
  assert.equal(calls, 0);

  writePlugin(home, { spec: "local-plugin", version: "2026.12.15-beta.1", exportedVersion: "2026.12.15-beta.1", absoluteDir: absolute });
  const mismatch = await runDoctor({ home, coreVersion: CORE_VERSION, fix: true, execFileImpl: async () => { calls++; } });
  const check = pluginCheck(mismatch, absolute);
  assert.equal(check.ok, false);
  assert.equal(check.status, "manual-path");
  assert.match(check.error, /update the checkout or the manifest pin/);
  assert.equal(calls, 0);
});

test("core dependency mismatch and invalid package metadata are reported", async (t) => {
  const { home } = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  const dir = writePlugin(home, { dep: "2026.12.15-beta.1" });
  let result = await runDoctor({ home, coreVersion: CORE_VERSION });
  assert.equal(pluginCheck(result, "@x/plugin").status, "core-mismatch");

  rmSync(path.join(dir, "package.json"));
  result = await runDoctor({ home, coreVersion: CORE_VERSION });
  assert.equal(pluginCheck(result, "@x/plugin").status, "missing");

  writeFileSync(path.join(dir, "package.json"), "{bad json");
  result = await runDoctor({ home, coreVersion: CORE_VERSION });
  assert.equal(pluginCheck(result, "@x/plugin").status, "invalid-package");
});
