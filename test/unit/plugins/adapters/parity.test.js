import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const ADAPTERS_DIR = path.join(ROOT, "plugins", "adapters");
const CANONICAL = path.join(ADAPTERS_DIR, "shared", "tool-use.js");

function adapterNames() {
  return readdirSync(ADAPTERS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "shared")
    .map((entry) => entry.name)
    .sort();
}

test("every adapter ships the canonical gh tool-use module and wires it into its hooks", () => {
  const adapters = adapterNames();
  assert.ok(adapters.length >= 2, `expected shipped adapters, found: ${adapters.join(", ")}`);
  const canonical = readFileSync(CANONICAL, "utf8");

  for (const name of adapters) {
    const dir = path.join(ADAPTERS_DIR, name, "winch");
    const modulePath = path.join(dir, "tool-use.js");
    assert.ok(existsSync(modulePath), `${name}: missing winch/tool-use.js`);
    assert.equal(
      readFileSync(modulePath, "utf8"),
      canonical,
      `${name}: tool-use.js drifted from plugins/adapters/shared/tool-use.js`,
    );

    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    assert.ok(pkg.files?.includes("tool-use.js"), `${name}: package.json files must include tool-use.js`);

    const entry = readFileSync(path.join(dir, "index.js"), "utf8");
    assert.match(entry, /from "\.\/tool-use\.js"/, `${name}: index.js must import ./tool-use.js`);
    assert.match(entry, /reportGhInvocation\s*\(/, `${name}: index.js must call reportGhInvocation`);

    const hooksPath = path.join(dir, "hooks.js");
    if (existsSync(hooksPath)) {
      const hooks = readFileSync(hooksPath, "utf8");
      assert.match(hooks, /from "\.\/tool-use\.js"/, `${name}: hooks.js must import ./tool-use.js`);
      assert.match(hooks, /reportGhInvocation\s*\(/, `${name}: hooks.js must call reportGhInvocation`);
    }
  }
});
