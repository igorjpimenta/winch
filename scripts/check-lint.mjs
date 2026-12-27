// check-lint.mjs — run ESLint on the JS changed since --base, so pre-existing
// code never fails it (same diff-based contract as check-style.mjs).
// Usage: node scripts/check-lint.mjs [--base <ref>]

import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function changedJsFiles(nameStatus) {
  const files = [];
  for (const row of nameStatus.split("\n").filter(Boolean)) {
    const parts = row.split("\t");
    if (parts[0].startsWith("D")) continue; // deleted: nothing to lint
    const file = parts[parts.length - 1];
    if (/\.(js|mjs)$/.test(file)) files.push(file);
  }
  return [...new Set(files)];
}

function git(args) {
  return execFileSync("git", args, { cwd: process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const baseAt = argv.indexOf("--base");
  const base = baseAt >= 0 ? argv[baseAt + 1] : "origin/main";

  let nameStatus;
  try {
    nameStatus = git(["diff", "--name-status", `${base}..HEAD`]);
  } catch {
    console.error(`FAIL: cannot resolve base ref ${base} (needs a full checkout, fetch-depth: 0)`);
    process.exit(1);
  }

  const files = changedJsFiles(nameStatus);
  if (!files.length) {
    console.log("ok: lint (no changed JS)");
    process.exit(0);
  }

  const eslint = spawnSync(path.join(process.cwd(), "node_modules", ".bin", "eslint"), files, {
    stdio: "inherit",
  });
  if (eslint.error) {
    console.error("FAIL: eslint is not installed here — run npm ci (CI's style job does)");
    process.exit(1);
  }
  if (eslint.status === 0) console.log(`ok: lint (${files.length} changed files vs ${base})`);
  process.exit(eslint.status ?? 1);
}
