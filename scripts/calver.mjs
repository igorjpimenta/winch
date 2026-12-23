// calver.mjs — the shared CalVer contract for scripts: the manifest version
// pattern, the beta.0 ban, zero-padded core detection and real calendar dates.

import { MANIFEST_VERSION_RE } from "../src/plugins/manifest.js";

function calverCore(version) {
  return String(version ?? "").split("-")[0];
}

export function zeroPaddedCore(version) {
  const core = calverCore(version);
  if (!/^\d+\.\d+\.\d+$/.test(core)) return null;
  const normalized = core.split(".").map(Number).join(".");
  return normalized === core ? null : normalized;
}

export function calverIsoDate(version) {
  return calverCore(version).replaceAll(".", "-");
}

function isRealCalverDate(core) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(core);
  if (!match) return false;
  const [, y, m, d] = match.map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * @param {string} version
 * @param {{ today?: string }} [options]
 * @returns {string[]}
 */
export function calverVersionProblems(version, { today } = {}) {
  const core = calverCore(version);
  const problems = [];
  if (!MANIFEST_VERSION_RE.test(String(version ?? ""))) {
    problems.push(`version "${version}" is not a valid CalVer pin (YYYY.M.D or YYYY.M.D-beta.N)`);
  }
  if (/-beta\.0$/.test(String(version ?? ""))) {
    problems.push(`version "${version}" uses beta.0 — same-day rebuilds start at beta.1`);
  }
  if (!isRealCalverDate(core)) {
    problems.push(`date "${core}" is not a real calendar date`);
  } else if (today && core > today.replaceAll("-", ".")) {
    problems.push(`date "${core}" is in the future (UTC today is ${today})`);
  }
  return problems;
}
