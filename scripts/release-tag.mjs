// release-tag.mjs — tag-time admission and registry tombstone gate shared
// by every publish job. PR-time CalVer policy lives in scripts/check-calver.mjs.
// Usage:
//   node scripts/release-tag.mjs channel [--prefix winch-<line>-]
//   node scripts/release-tag.mjs gate
// Writes tag=beta|latest or skip=true|false to $GITHUB_OUTPUT when set.

import { appendFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";

const RELEASE_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

function normalizeCore(version) {
  return version.split(".").map(Number).join(".");
}

export function validateReleaseTag({ refName, prefix = "", packageVersion, today }) {
  if (!refName.startsWith(prefix)) {
    return { ok: false, error: `tag ${refName} is not release pattern ${prefix}<semver>[-prerelease]` };
  }
  const tag = refName.slice(prefix.length);
  if (!RELEASE_RE.test(tag)) {
    return { ok: false, error: `tag ${refName} is not release pattern ${prefix}<semver>[-prerelease]` };
  }
  if (tag !== packageVersion) {
    return { ok: false, error: `tag ${refName} != package.json ${packageVersion} — bump package.json first` };
  }
  const core = tag.split("-")[0];
  const normalized = normalizeCore(core);
  if (normalized !== core) {
    return { ok: false, error: `version ${core} has zero-padded components; npm normalizes them (use ${normalized})` };
  }
  const tagDate = normalized.replaceAll(".", "-");
  const utcDate = normalizeCore(today.replaceAll("-", ".")).replaceAll(".", "-");
  if (tagDate !== utcDate) {
    return { ok: false, error: `tag date ${tagDate} != UTC date ${utcDate} — rename the version` };
  }
  return { ok: true, tag, channel: tag.includes("-") ? "beta" : "latest" };
}

export function checkRegistryGate({ packageName, version, runNpm }) {
  const time = runNpm(["view", packageName, "time", "--json"]);
  const times = time.status === 0 ? String(time.stdout ?? "") : "{}";
  if (!times.includes(JSON.stringify(version))) {
    return { skip: false, message: `${packageName}@${version} is unused on the registry` };
  }
  const live = runNpm(["view", `${packageName}@${version}`, "version"]);
  if (live.status === 0) {
    return {
      skip: true,
      notice: `${packageName}@${version} is already published; skipping (tag kept for provenance)`,
    };
  }
  return {
    skip: null,
    error: `${packageName}@${version} was published before and unpublished — a seen version can never return; pick a new version`,
  };
}

function writeOutput(key, value) {
  const line = `${key}=${value}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  else process.stdout.write(line);
}

function runNpm(args) {
  const res = spawnSync("npm", args, { encoding: "utf8" });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function main(argv) {
  const [command, ...rest] = argv;
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  if (command === "channel") {
    const prefixFlag = rest.indexOf("--prefix");
    const prefix = prefixFlag === -1 ? "" : rest[prefixFlag + 1] ?? "";
    const result = validateReleaseTag({
      refName: process.env.GITHUB_REF_NAME ?? "",
      prefix,
      packageVersion: pkg.version,
      today: new Date().toISOString().slice(0, 10),
    });
    if (!result.ok) {
      console.error(`::error::${result.error}`);
      process.exitCode = 1;
      return;
    }
    writeOutput("tag", result.channel);
    return;
  }
  if (command === "gate") {
    const result = checkRegistryGate({
      packageName: pkg.name,
      version: pkg.version,
      runNpm,
    });
    if (result.error) {
      console.error(`::error::${result.error}`);
      process.exitCode = 1;
      return;
    }
    if (result.notice) console.log(`::notice::${result.notice}`);
    else if (result.message) console.log(result.message);
    writeOutput("skip", String(result.skip));
    return;
  }
  console.error("usage: release-tag.mjs (channel [--prefix <prefix>] | gate)");
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
