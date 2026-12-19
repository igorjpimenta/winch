// check-calver.mjs — the CalVer contract as CI, mirroring
// scripts/check-release-tag.sh: the version is a real UTC calendar date,
// never in the future, never moved backward, same-day rebuilds start at
// beta.1, and the core and github-plugin packages move as one train.
// Usage: node scripts/check-calver.mjs [--base origin/main]

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { MANIFEST_VERSION_RE } from "../src/plugins/manifest.js";

export function checkCalver({
  version,
  pluginVersion,
  coreDepVersion = null,
  baseVersion = null,
  today = new Date().toISOString().slice(0, 10),
}) {
  const failures = [];

  for (const [label, v] of [["package.json", version], ["plugin package.json", pluginVersion]]) {
    if (!MANIFEST_VERSION_RE.test(v)) {
      failures.push(`${label} version "${v}" is not a valid CalVer pin (YYYY.M.D or YYYY.M.D-beta.N)`);
    }
    if (/-beta\.0$/.test(v)) {
      failures.push(`${label} version "${v}" uses beta.0 — same-day rebuilds start at beta.1`);
    }
  }

  for (const [label, v] of [["package.json", version], ["plugin package.json", pluginVersion]]) {
    const date = v.split("-")[0];
    const [y, m, d] = date.split(".").map(Number);
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`) {
      failures.push(`${label} date "${date}" is not a real calendar date`);
    } else if (date > today.replaceAll("-", ".")) {
      failures.push(`${label} date "${date}" is in the future (UTC today is ${today})`);
    }
  }

  if (version !== pluginVersion) {
    failures.push(`version drift: package.json ${version} != plugin package.json ${pluginVersion}`);
  }

  if (coreDepVersion && coreDepVersion !== version) {
    failures.push(
      `plugin dependency drift: @igorjpimenta/winch pinned to ${coreDepVersion}, core is ${version} — align the pin`
    );
  }

  const rank = (v) => {
    const [y, m, d] = v.split("-")[0].split(".").map(Number);
    return y * 10000 + m * 100 + d;
  };
  const betaRank = (v) => {
    const b = v.match(/-beta\.(\d+)$/);
    return b ? Number(b[1]) : 0;
  };

  if (baseVersion && baseVersion !== version) {
    if (rank(version) < rank(baseVersion) || (rank(version) === rank(baseVersion) && betaRank(version) <= betaRank(baseVersion))) {
      failures.push(`version moved backward: ${version} < base ${baseVersion}`);
    } else if (version.split("-")[0] !== today.replaceAll("-", ".")) {
      failures.push(
        `version changed to ${version} but its date is not UTC today (${today.replaceAll("-", ".")}) — re-cut with today's date`
      );
    }
  }

  return failures;
}

function readVersion(file) {
  return JSON.parse(readFileSync(path.resolve(file), "utf8")).version;
}

const baseArgIndex = process.argv.indexOf("--base");
let baseVersion = null;
if (baseArgIndex !== -1) {
  const ref = process.argv[baseArgIndex + 1];
  baseVersion = JSON.parse(
    execFileSync("git", ["show", `${ref}:package.json`], { encoding: "utf8" })
  ).version;
}

const failures = checkCalver({
  version: readVersion("package.json"),
  pluginVersion: readVersion("plugins/server/github/winch/package.json"),
  coreDepVersion: JSON.parse(
    readFileSync(path.resolve("plugins/server/github/winch/package.json"), "utf8")
  ).dependencies?.["@igorjpimenta/winch"] ?? null,
  baseVersion,
});

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
}
console.log(`calver contract holds: ${readVersion("package.json")}`);
