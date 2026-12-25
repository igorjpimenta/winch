// loader.test.js — strict plugin loading, version pinning and registration
// contract checks before the store opens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadPlugins } from "../../../../src/plugins/loader.js";
import { CORE_VERSION, tempHome, writePlugin } from "./_helpers.js";

test("absent manifest yields an empty plugin plan", async (t) => {
  const { home } = tempHome(t);
  const plan = await loadPlugins({ home, coreVersion: CORE_VERSION });
  assert.deepEqual(plan.plugins, []);
  assert.equal(plan.commands.size, 0);
  assert.equal(plan.serverTasks.size, 0);
});

test("loads a pinned plugin and exposes its registration contract", async (t) => {
  const { home } = tempHome(t);
  const spec = "@x/plugin";
  const source = `export const version = ${JSON.stringify(CORE_VERSION)};
export default {
  name: "fake",
  version: ${JSON.stringify(CORE_VERSION)},
  register(api) {
    api.registerMigrations([{ id: "001_fake", sql: "CREATE TABLE fake_table (id TEXT);" }]);
    api.extendCapability("repo", {
      verbs: { fake_verb: { class: "prepare", network: false, summary: "does nothing", args: { type: "object", additionalProperties: false, properties: {} } } },
      actions: { fake_verb: () => ({ ok: true }) },
      read: ({ itemId }) => ({ fake: { itemId } }),
    });
    api.registerCommands("fake", (args, ctx) => ({ args, keys: Object.keys(ctx) }));
    api.registerServerTask("fake.task", () => ({ stop() {} }));
    globalThis.__fakePluginInfo = api.pluginInfo;
  },
};
`;
  writePlugin(home, { spec, source });
  writeFileSync(
    path.join(home, ".winch", "plugins.json"),
    JSON.stringify({ plugins: { [spec]: CORE_VERSION } }),
  );
  const plan = await loadPlugins({ home, coreVersion: CORE_VERSION });
  assert.equal(plan.plugins.length, 1);
  assert.equal(plan.plugins[0].name, "fake");
  assert.equal(plan.plugins[0].installedVersion, CORE_VERSION);
  assert.deepEqual(plan.plugins[0].migrations.map((m) => m.id), ["001_fake"]);
  assert.ok(plan.extensions.get("repo").verbs.fake_verb);
  assert.equal(typeof plan.commands.get("fake"), "function");
  assert.equal(typeof plan.serverTasks.get("fake.task"), "function");
  assert.deepEqual(globalThis.__fakePluginInfo, {
    name: "fake",
    version: CORE_VERSION,
    declaredVersion: CORE_VERSION,
    installedVersion: CORE_VERSION,
    packageName: spec,
  });
  delete globalThis.__fakePluginInfo;
});

test("malformed manifest and unresolved packages refuse before loading", async (t) => {
  const bad = tempHome(t, { rawManifest: '{"plugins":{"@x/y":"^2026.12.16"}}' });
  await assert.rejects(() => loadPlugins({ home: bad.home, coreVersion: CORE_VERSION }), /exact CalVer/);

  const missing = tempHome(t, { manifest: { plugins: { "@x/missing": CORE_VERSION } } });
  await assert.rejects(() => loadPlugins({ home: missing.home, coreVersion: CORE_VERSION }), /not found .*winch doctor --fix/);
});

test("installed, exported and core dependency versions must match the pin", async (t) => {
  const pin = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(pin.home, { version: "2026.12.15-beta.1" });
  await assert.rejects(() => loadPlugins({ home: pin.home, coreVersion: CORE_VERSION }), /installed version .* does not match manifest pin/);

  const exported = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(exported.home, { exportedVersion: "2026.12.15-beta.1" });
  await assert.rejects(() => loadPlugins({ home: exported.home, coreVersion: CORE_VERSION }), /exported version .* does not match manifest pin/);

  const dep = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(dep.home, { dep: "2026.12.15-beta.1" });
  await assert.rejects(() => loadPlugins({ home: dep.home, coreVersion: CORE_VERSION }), /requires @igorjpimenta\/winch 2026\.12\.15-beta\.1/);

  const name = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  const dir = writePlugin(name.home, {});
  const pkg = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(path.join(dir, "package.json"), "utf8")));
  pkg.name = "@x/other";
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
  await assert.rejects(() => loadPlugins({ home: name.home, coreVersion: CORE_VERSION }), /does not match the manifest key/);
});

test("invalid plugin exports, duplicate names/verbs/namespaces and registration errors refuse", async (t) => {
  const noRegister = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(noRegister.home, { source: `export default { name: "fake", version: ${JSON.stringify(CORE_VERSION)} };` });
  await assert.rejects(() => loadPlugins({ home: noRegister.home, coreVersion: CORE_VERSION }), /register must be a function/);

  const asyncRegister = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(asyncRegister.home, { source: `export default { name: "fake", version: ${JSON.stringify(CORE_VERSION)}, async register() {} };` });
  await assert.rejects(() => loadPlugins({ home: asyncRegister.home, coreVersion: CORE_VERSION }), /register must be synchronous/);

  const dupVerb = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(dupVerb.home, {
    source: `export default { name: "fake", version: ${JSON.stringify(CORE_VERSION)}, register(api) {
      api.extendCapability("repo", { verbs: { bind: { class: "bind", network: false, summary: "dup", args: { type: "object", properties: {} } } }, actions: { bind: () => {} } });
    } };`,
  });
  await assert.rejects(() => loadPlugins({ home: dupVerb.home, coreVersion: CORE_VERSION }), /duplicate verb repo\.bind/);

  const dupCommand = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(dupCommand.home, {
    source: `export default { name: "fake", version: ${JSON.stringify(CORE_VERSION)}, register(api) {
      api.registerCommands("fake", () => 0); api.registerCommands("fake", () => 0);
    } };`,
  });
  await assert.rejects(() => loadPlugins({ home: dupCommand.home, coreVersion: CORE_VERSION }), /duplicate plugin command namespace/);

  const missingAction = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(missingAction.home, {
    source: `export default { name: "fake", version: ${JSON.stringify(CORE_VERSION)}, register(api) {
      api.extendCapability("repo", { verbs: { x: { class: "prepare", network: false, summary: "x", args: { type: "object", properties: {} } } } });
    } };`,
  });
  await assert.rejects(() => loadPlugins({ home: missingAction.home, coreVersion: CORE_VERSION }), /has no action handler/);
});

test("plugin verb risk metadata is validated when present and may be omitted for fail-safe review", async (t) => {
  const bad = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(bad.home, {
    source: `export default { name: "fake", version: ${JSON.stringify(CORE_VERSION)}, register(api) {
      api.extendCapability("repo", { verbs: { x: { class: "prepare", network: false, summary: "x", risk: { humanReview: "yes" }, args: { type: "object", properties: {} } } }, actions: { x: () => {} } });
    } };`,
  });
  await assert.rejects(() => loadPlugins({ home: bad.home, coreVersion: CORE_VERSION }), /risk\.humanReview must be a boolean/);

  const badCondition = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(badCondition.home, {
    source: `export default { name: "fake", version: ${JSON.stringify(CORE_VERSION)}, register(api) {
      api.extendCapability("repo", { verbs: { x: { class: "prepare", network: false, summary: "x", risk: { humanReview: true, when: { arg: "force" } }, args: { type: "object", properties: {} } } }, actions: { x: () => {} } });
    } };`,
  });
  await assert.rejects(() => loadPlugins({ home: badCondition.home, coreVersion: CORE_VERSION }), /risk\.when\.equals is required/);

  const omitted = tempHome(t, { manifest: { plugins: { "@x/plugin": CORE_VERSION } } });
  writePlugin(omitted.home, {
    source: `export default { name: "fake", version: ${JSON.stringify(CORE_VERSION)}, register(api) {
      api.extendCapability("repo", { verbs: { x: { class: "prepare", network: false, summary: "x", args: { type: "object", properties: {} } } }, actions: { x: () => {} } });
    } };`,
  });
  const plan = await loadPlugins({ home: omitted.home, coreVersion: CORE_VERSION });
  assert.equal(plan.extensions.get("repo").verbs.x.risk, undefined);
});

test("two plugins cannot register the same plugin name or command namespace", async (t) => {
  const { home } = tempHome(t, {
    manifest: { plugins: { "@x/one": CORE_VERSION, "@x/two": CORE_VERSION } },
  });
  writePlugin(home, { spec: "@x/one", source: `export default { name: "same", version: ${JSON.stringify(CORE_VERSION)}, register() {} };` });
  writePlugin(home, { spec: "@x/two", source: `export default { name: "same", version: ${JSON.stringify(CORE_VERSION)}, register() {} };` });
  await assert.rejects(() => loadPlugins({ home, coreVersion: CORE_VERSION }), /duplicate plugin name/);
});
