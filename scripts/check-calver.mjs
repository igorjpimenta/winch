// check-calver.mjs — the CalVer contract as CI, mirroring
// scripts/check-release-tag.sh, scanned across every package.json in the
// repo: valid CalVer pin, real UTC date never in the future, same-day
// rebuilds start at beta.1 with contiguous numbering, no package moves
// backward against the base, and any dependency on the core
// (@igorjpimenta/winch) is pinned to the core's exact version. A package
// whose package.json changed in the PR must carry UTC today as its date;
// untouched packages keep their base version.
// Usage: node scripts/check-calver.mjs --base origin/main

import { readFileSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { MANIFEST_VERSION_RE } from "../src/plugins/manifest.js";

const SKIP_DIRS = new Set(["node_modules", ".git", ".migrations"]);

export function discoverPackages(root = process.cwd()) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = path.join(dir, entry);
      let stat;
      try { stat = statSync(full); } catch { continue; }
      if (stat.isDirectory()) walk(full);
      else if (entry === "package.json") found.push(path.relative(root, full).replaceAll("\\", "/"));
    }
  };
  walk(root);
  return found.sort();
}

// Ranks a CalVer version chronologically; the beta number breaks same-day ties.
function rank(version) {
  const [y, m, d] = version.split("-")[0].split(".").map(Number);
  const beta = version.match(/-beta\.(\d+)$/);
  return y * 1_000_000_00 + m * 10_000 + d * 100 + (beta ? Number(beta[1]) : 0);
}

// A stable cut reads as beta 0: it ends the day's beta train.
function betaOf(version) {
  const m = version.match(/-beta\.(\d+)$/);
  return m ? Number(m[1]) : 0;
}

export function checkCalver({ packages, base = {}, touched = [], today }) {
  const failures = [];
  const root = packages.find((p) => p.file === "package.json");
  if (!root) {
    failures.push("no root package.json found");
    return failures;
  }
  const coreVersion = root.version;

  // In-repo dependencies pin the current version exactly.
  const byName = new Map(packages.filter((p) => p.name).map((p) => [p.name, p.version]));

  for (const pkg of packages) {
    const where = `package.json ${pkg.file}`;
    if (!MANIFEST_VERSION_RE.test(pkg.version)) {
      failures.push(`${where} version "${pkg.version}" is not a valid CalVer pin (YYYY.M.D or YYYY.M.D-beta.N)`);
    }
    if (/-beta\.0$/.test(pkg.version)) {
      failures.push(`${where} version "${pkg.version}" uses beta.0 — same-day rebuilds start at beta.1`);
    }
    const date = pkg.version.split("-")[0];
    const [y, m, d] = date.split(".").map(Number);
    const parsed = new Date(Date.UTC(y, m - 1, d));
    const roundTrips = !Number.isNaN(parsed.getTime())
      && parsed.toISOString().slice(0, 10) === `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (!roundTrips) {
      failures.push(`${where} date "${date}" is not a real calendar date`);
    } else if (date > today.replaceAll("-", ".")) {
      failures.push(`${where} date "${date}" is in the future (UTC today is ${today})`);
    }

    const baseVersion = base[pkg.file];
    if (baseVersion && rank(pkg.version) < rank(baseVersion)) {
      failures.push(`${where} version moved backward: ${pkg.version} < base ${baseVersion}`);
    }
    const touchedThis = touched.includes(pkg.file);
    if (baseVersion && pkg.version !== baseVersion) {
      if (touchedThis) {
        const todayDate = today.replaceAll("-", ".");
        if (pkg.version.split("-")[0] !== todayDate) {
          failures.push(`${where} changed to ${pkg.version} but its date is not UTC today (${todayDate}) — re-cut with today's date`);
        }
        const baseBeta = betaOf(baseVersion);
        const nextBeta = betaOf(pkg.version);
        if (pkg.version.split("-")[0] === baseVersion.split("-")[0]) {
          if (baseBeta + 1 !== nextBeta) {
            failures.push(`${where} skipped a beta number: ${baseVersion} -> ${pkg.version} (same-day rebuilds increment the beta by one)`);
          }
        } else if (nextBeta > 1) {
          failures.push(`${where} starts a new day at -beta.${nextBeta} — a fresh day's train starts at beta.1`);
        }
      } else {
        failures.push(`${where} is untouched by the PR but its version moved ${baseVersion} -> ${pkg.version}`);
      }
    }

    for (const dep of pkg.localDeps ?? []) {
      const current = byName.get(dep.name);
      if (!current || dep.specified === current) continue;
      failures.push(
        `${where} drift: ${dep.name} pinned to ${dep.specified}, ${dep.name} is ${current} — align the pin`
      );
    }
  }

  return failures;
}

function gitDiffChanged(baseRef) {
  return execFileSync("git", ["diff", "--name-only", `${baseRef}...HEAD`], { encoding: "utf8" })
    .split("\n").map((l) => l.trim()).filter(Boolean);
}

function baseVersionFor(baseRef, file) {
  try {
    return JSON.parse(execFileSync("git", ["show", `${baseRef}:${file}`], { encoding: "utf8" })).version;
  } catch {
    return null; // package added in this PR
  }
}

const baseArgIndex = process.argv.indexOf("--base");
const baseRef = baseArgIndex !== -1 ? process.argv[baseArgIndex + 1] : null;

const files = discoverPackages();
const touched = baseRef ? gitDiffChanged(baseRef).filter((f) => files.includes(f)) : [];
const DEP_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const packages = files.map((file) => {
  const manifest = JSON.parse(readFileSync(path.resolve(file), "utf8"));
  const localDeps = [];
  for (const section of DEP_SECTIONS) {
    for (const [name, specified] of Object.entries(manifest[section] ?? {})) {
      localDeps.push({ name, specified });
    }
  }
  return {
    file,
    name: manifest.name ?? null,
    version: manifest.version,
    localDeps,
  };
});
const base = {};
for (const file of files) base[file] = baseRef ? baseVersionFor(baseRef, file) : null;

const failures = checkCalver({
  packages,
  base,
  touched,
  today: new Date().toISOString().slice(0, 10),
});

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
}
console.log(`calver contract holds across ${files.length} package.json files: ${packages.find((p) => p.file === "package.json").version}`);
