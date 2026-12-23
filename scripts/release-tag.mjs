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
import { MANIFEST_VERSION_RE } from "../src/plugins/manifest.js";
import { calverIsoDate, calverVersionProblems, zeroPaddedCore } from "./calver.mjs";

/**
 * @param {{ refName: string, prefix?: string, packageVersion: string, today: string }} options
 * @returns {{ ok: boolean, tag?: string, channel?: string, error?: string }}
 */
export function validateReleaseTag({ refName, prefix = "", packageVersion, today }) {
  const pattern = `${prefix}<semver>[-prerelease]`;
  if (!refName.startsWith(prefix)) return { ok: false, error: `tag ${refName} is not release pattern ${pattern}` };
  const tag = refName.slice(prefix.length);
  const padded = zeroPaddedCore(tag);
  if (!MANIFEST_VERSION_RE.test(tag) && !padded) {
    return { ok: false, error: `tag ${refName} is not release pattern ${pattern}` };
  }
  if (tag !== packageVersion) {
    return { ok: false, error: `tag ${refName} != package.json ${packageVersion} — bump package.json first` };
  }
  if (padded) {
    return { ok: false, error: `version ${tag.split("-")[0]} has zero-padded components; npm normalizes them (use ${padded})` };
  }
  const [problem] = calverVersionProblems(tag, { today });
  if (problem) return { ok: false, error: problem };
  const tagDate = calverIsoDate(tag);
  const utcDate = calverIsoDate(today.replaceAll("-", "."));
  if (tagDate !== utcDate) {
    return { ok: false, error: `tag date ${tagDate} != UTC date ${utcDate} — rename the version` };
  }
  return { ok: true, tag, channel: tag.includes("-") ? "beta" : "latest" };
}

/**
 * @param {{ packageName: string, version: string, runNpm: (args: string[]) => { status: number | null, stdout: string, stderr: string } }} options
 * @returns {{ skip: boolean | null, message?: string, notice?: string, error?: string }}
 */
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

function readPrefix(rest) {
  const prefixFlag = rest.indexOf("--prefix");
  return prefixFlag === -1 ? "" : rest[prefixFlag + 1] ?? "";
}

function fail(error) {
  console.error(`::error::${error}`);
  process.exitCode = 1;
}

function channelCommand(rest, pkg) {
  const result = validateReleaseTag({
    refName: process.env.GITHUB_REF_NAME ?? "",
    prefix: readPrefix(rest),
    packageVersion: pkg.version,
    today: new Date().toISOString().slice(0, 10),
  });
  if (!result.ok) return fail(result.error);
  writeOutput("tag", result.channel);
}

function gateCommand(pkg) {
  const result = checkRegistryGate({
    packageName: pkg.name,
    version: pkg.version,
    runNpm,
  });
  if (result.error) return fail(result.error);
  if (result.notice) console.log(`::notice::${result.notice}`);
  else if (result.message) console.log(result.message);
  writeOutput("skip", String(result.skip));
}

function main(argv) {
  const [command, ...rest] = argv;
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  if (command === "channel") return channelCommand(rest, pkg);
  if (command === "gate") return gateCommand(pkg);
  console.error("usage: release-tag.mjs (channel [--prefix <prefix>] | gate)");
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
