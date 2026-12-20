// The engines a capability runs on: external binaries it shells out to, in
// package.json's engines shape; the enable preflight refuses with the fix
// named.

import { execFileSync } from "node:child_process";

// Only x.y.z parses; shorter or garbage is as good as absent.
export function parseBinaryVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""));
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

// A malformed entry would only surface as a confusing probe error at enable
// time; the registry refuses it at build. Spec "*" is presence-only.
export function validateEnginesSpec(engines, name) {
  if (engines === undefined) return;
  if (engines === null || typeof engines !== "object" || Array.isArray(engines)) {
    throw new Error(`winch: capability ${JSON.stringify(name)} declares engines as ${Array.isArray(engines) ? "a list" : typeof engines} — expected { bin: spec }`);
  }
  for (const [bin, spec] of Object.entries(engines)) {
    if (!bin || typeof spec !== "string" || (spec !== "*" && parseBinaryVersion(spec) === null)) {
      throw new Error(`winch: capability ${JSON.stringify(name)} declares a malformed engine ${JSON.stringify(bin)}: ${JSON.stringify(spec)} — spec is a floor like ">=2.20.0" or "*"`);
    }
  }
}

export function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  }
  return 0;
}

// Missing, unresolvable, --version failure: all read the same — no usable
// dependency.
function probeBinary(bin) {
  try {
    return execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

export function engineProblems(engines, { probe = probeBinary } = {}) {
  const problems = [];
  for (const [bin, spec] of Object.entries(engines ?? {})) {
    const floor = spec === "*" ? null : parseBinaryVersion(spec);
    const out = probe(bin);
    if (out === null) {
      problems.push({ bin, since: spec, have: null, reason: "missing" });
      continue;
    }
    const have = parseBinaryVersion(out);
    if (floor === null) continue;
    if (have === null || compareVersions(have, floor) < 0) {
      problems.push({ bin, since: spec, have: have === null ? null : have, reason: have === null ? "missing" : "old" });
    }
  }
  return problems;
}

export function describeEngines(name, problems) {
  return problems.map(({ bin, since, have, reason }) => {
    if (reason === "missing") {
      return `${name} needs ${bin} on PATH — install it and run the command again`;
    }
    return `${name} needs ${bin} ${since} on PATH (found ${have})`;
  }).join("; ");
}
