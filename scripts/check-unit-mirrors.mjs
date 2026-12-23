// check-unit-mirrors.mjs — enforce the unit-test mirror policy from
// test/AGENTS.md: test/unit/<path>.test.js covers <path>.js (or <path>.mjs),
// with TypeScript sources accepted for the TUI package and
// test/unit/package.test.js covering package.json.
// Usage: node scripts/check-unit-mirrors.mjs

import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function walkTests(dir, root, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkTests(full, root, out);
      continue;
    }
    if (!entry.endsWith(".test.js")) continue;
    out.push(path.relative(root, full).replaceAll("\\", "/"));
  }
  return out;
}

export function findMirrorViolations(root = process.cwd()) {
  const violations = [];
  for (const file of walkTests(path.join(root, "test", "unit"), root).sort()) {
    const relative = file.slice("test/unit/".length);
    if (relative === "package.test.js") {
      if (!existsSync(path.join(root, "package.json"))) violations.push({ test: file, source: "package.json" });
      continue;
    }
    const stem = relative.slice(0, -".test.js".length);
    const candidates = stem.startsWith("plugins/server/tui/winch/")
      ? [`${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.mjs`]
      : [`${stem}.js`, `${stem}.mjs`];
    if (!candidates.some((candidate) => existsSync(path.join(root, candidate)))) {
      violations.push({ test: file, source: candidates.join(" or ") });
    }
  }
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const violations = findMirrorViolations();
  if (violations.length) {
    for (const { test, source } of violations) {
      console.error(`FAIL: ${test} has no mirrored source (${source})`);
    }
    process.exit(1);
  }
  console.log("unit test mirror policy holds");
}
