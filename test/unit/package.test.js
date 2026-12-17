// package.test.js — the repo root is an MCP server package, not an
// openclaw extension. A clone under a harness's extension directory must not
// be auto-discovered as a second winch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..", "..");

test("root package does not declare a harness extension surface", () => {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.openclaw, undefined);
  assert.equal(existsSync(path.join(root, "openclaw.plugin.json")), false);
});

test("the openclaw adapter keeps its own manifest and id", () => {
  const manifest = JSON.parse(
    readFileSync(path.join(root, "plugins/adapters/openclaw/winch/openclaw.plugin.json"), "utf8")
  );
  assert.equal(manifest.id, "winch");
});

// The adapter ships as its own npm package (@igorjpimenta/winch-openclaw), so
// the plugin manifest lives at THAT package's root — the core package stays
// harness-free. `openclaw plugins install` reads these two fields.
test("the adapter is publishable as its own openclaw plugin package", () => {
  const dir = path.join(root, "plugins/adapters/openclaw/winch");
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.equal(pkg.name, "@igorjpimenta/winch-openclaw");
  assert.deepEqual(pkg.openclaw?.extensions, ["./index.js"]);
  assert.ok(pkg.files.includes("openclaw.plugin.json"), "plugin manifest ships in the tarball");
  // Every local module the entry imports must ship: the tarball is a file
  // whitelist, so a missing entry fails only at install time on the host.
  const entry = readFileSync(path.join(dir, "index.js"), "utf8");
  const localImports = [...entry.matchAll(/from "(\.\/[^"]+)"/g)].map((m) => m[1].replace("./", ""));
  for (const file of localImports) {
    assert.ok(pkg.files.includes(file), `${file} is imported by index.js but not in files[]`);
  }
  assert.ok(existsSync(path.join(dir, "openclaw.plugin.json")));
  assert.equal(pkg.private, undefined, "publishable, not a private workspace package");
});

// Startup activation is explicit: the host boot-loads only manifests that set
// activation.onStartup, and register() is where the claim route and service bind.
test("the adapter opts into startup activation", () => {
  const manifest = JSON.parse(
    readFileSync(path.join(root, "plugins/adapters/openclaw/winch/openclaw.plugin.json"), "utf8")
  );
  assert.equal(manifest.activation?.onStartup, true);
});

function localImportsOf(fileText) {
  return [...fileText.matchAll(/(?:from|import)\s*\(?\s*["'](\.\/[^"']+|\.\.\/[^"']+)["']/g)].map((m) => m[1]);
}

function assertPackageImportsShip(dir, pkg, entryFiles) {
  const queue = [...entryFiles];
  const seen = new Set();
  while (queue.length > 0) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const full = path.join(dir, rel);
    assert.ok(existsSync(full), `${rel} listed/imported but missing on disk`);
    assert.ok(pkg.files.includes(rel), `${rel} is imported but missing from files[]`);
    if (!rel.endsWith(".js") && !rel.endsWith(".mjs")) continue;
    const text = readFileSync(full, "utf8");
    for (const spec of localImportsOf(text)) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      queue.push(resolved);
    }
  }
}

test("the claude adapter is a self-contained publishable plugin package", () => {
  const dir = path.join(root, "plugins/adapters/claude/winch");
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.equal(pkg.name, "@igorjpimenta/winch-claude");
  assert.equal(pkg.private, undefined, "publishable, not a private workspace package");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "hooks/register.js");
  for (const file of pkg.files) {
    assert.ok(existsSync(path.join(dir, file)), `${file} in files[] must exist`);
  }
  for (const file of [
    ".claude-plugin/plugin.json", ".mcp.json", "hooks/hooks.json", "hooks/register.js",
    "lib/config.js", "lib/identity.js", "lib/usage.js", "lib/lock.js", "lib/ensure-sidecar.js",
    "lib/sidecar.js", "lib/dispatch.js", "lib/runner.js", "README.md",
  ]) {
    assert.ok(pkg.files.includes(file), `${file} ships in the tarball`);
  }
  // Walk every shipped JS module's relative imports; the npm file whitelist is
  // the install boundary, so an omitted module fails only on the host.
  assertPackageImportsShip(dir, pkg, pkg.files.filter((f) => f.endsWith(".js")));
  assert.ok(existsSync(path.join(dir, ".claude-plugin/plugin.json")));
});

test("claude plugin manifest, MCP config and repo marketplace agree", () => {
  const dir = path.join(root, "plugins/adapters/claude/winch");
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(path.join(dir, ".claude-plugin/plugin.json"), "utf8"));
  assert.equal(manifest.name, "winch");
  assert.equal(manifest.version, pkg.version);
  for (const key of ["harness", "consumer_id", "executor_id", "dispatch_url", "sidecar_port"]) {
    assert.ok(manifest.userConfig?.[key], `userConfig.${key} declared`);
  }
  assert.equal(manifest.userConfig.harness.default, "claude");
  assert.equal(manifest.userConfig.dispatch_url.default, "http://127.0.0.1:38293");
  assert.equal(manifest.userConfig.sidecar_port.default, 0);

  const mcp = JSON.parse(readFileSync(path.join(dir, ".mcp.json"), "utf8"));
  const server = mcp.mcpServers?.winch;
  assert.equal(server?.command, "winch");
  assert.deepEqual(server?.args, ["serve", "--mcp", "stdio"]);
  assert.equal(server?.env?.WINCH_HARNESS, "${user_config.harness}");

  const hooksJson = JSON.parse(readFileSync(path.join(dir, "hooks/hooks.json"), "utf8"));
  assert.deepEqual(hooksJson.modules, ["./register.js"]);

  const marketplace = JSON.parse(readFileSync(path.join(root, ".claude-plugin/marketplace.json"), "utf8"));
  const entry = marketplace.plugins?.find((p) => p.name === "winch");
  assert.ok(entry, "marketplace lists the winch plugin");
  assert.equal(entry.source, "./plugins/adapters/claude/winch");
});

test("claude plugin ships no legacy hook, collector, settings patch or transcript parsing surface", () => {
  const dir = path.join(root, "plugins/adapters/claude/winch");
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const shipped = pkg.files.filter((f) => f.endsWith(".js") || f.endsWith(".json"));
  const forbidden = [/OTEL/i, /OTLP/i, /settings\.json/i, /transcript_path/, /PermissionRequest/, /\.jsonl\b/];
  for (const rel of shipped) {
    const text = readFileSync(path.join(dir, rel), "utf8");
    for (const pattern of forbidden) {
      assert.equal(pattern.test(text), false, `${rel} must not reference ${pattern}`);
    }
  }
  // In-process mods have no Node globals/timers: host hooks are pure ESM and
  // reach Node only through the detached sidecar/ensure script.
  for (const rel of ["hooks/register.js", "lib/config.js", "lib/identity.js", "lib/usage.js"]) {
    const text = readFileSync(path.join(dir, rel), "utf8");
    assert.doesNotMatch(text, /from\s+["']node:/, `${rel} must not import node builtins`);
    assert.doesNotMatch(text, /(?<![\w.$])process\.|\brequire\(|\bBuffer\b|\bsetTimeout\b|\bsetInterval\b/, `${rel} must stay host-mod pure`);
  }
});

test("the opencode adapter ships every module it imports", () => {
  const dir = path.join(root, "plugins/adapters/opencode/winch");
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.equal(pkg.name, "@igorjpimenta/winch-opencode");
  assertPackageImportsShip(dir, pkg, ["index.js", "hooks.js", "dispatch.js", "resume.js", "usage.js", "identity.js", "hitl.js"]);
});

test("the openclaw adapter ships every module it imports", () => {
  const dir = path.join(root, "plugins/adapters/openclaw/winch");
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  assertPackageImportsShip(dir, pkg, ["index.js", "meta.js", "dispatch.js", "wake.js", "usage.js", "hitl.js"]);
});

test("the publish workflow carries the claude release line", () => {
  const workflow = readFileSync(path.join(root, ".github/workflows/publish.yml"), "utf8");
  assert.match(workflow, /"winch-claude-\[0-9\]\*"/);
  assert.match(workflow, /\n  claude:\n/);
  assert.match(workflow, /winch-claude-\$\{?TAG|#winch-claude-/);
  assert.match(workflow, /working-directory: plugins\/adapters\/claude\/winch/);
  assert.match(workflow, /startsWith\(github\.ref_name, 'winch-claude-'\)/);
  assert.match(workflow, /startsWith\(github\.ref_name, 'winch-claude-'\) == false/);
});
