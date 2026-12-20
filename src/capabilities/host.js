// External binaries a capability shells out to; the enable preflight
// refuses the host with the fix named.

import { execFileSync } from "node:child_process";

// Only x.y.z parses; shorter or garbage is as good as absent.
export function parseBinaryVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""));
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

// A malformed entry would only surface as a confusing probe error at enable
// time; the registry refuses it at build.
export function validateHostSpec(host, name) {
  if (host === undefined) return;
  if (!Array.isArray(host)) throw new Error(`winch: capability ${JSON.stringify(name)} declares host dependencies as ${typeof host}, not a list`);
  for (const entry of host) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry) || typeof entry.bin !== "string" || !entry.bin) {
      throw new Error(`winch: capability ${JSON.stringify(name)} declares a malformed host dependency ${JSON.stringify(entry)} — expected { bin, since? }`);
    }
    if (entry.since !== undefined && !/^\d+\.\d+\.\d+$/.test(entry.since)) {
      throw new Error(`winch: capability ${JSON.stringify(name)} declares ${entry.bin} floor ${JSON.stringify(entry.since)} — since is x.y.z or absent`);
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

export function hostProblems(spec, { probe = probeBinary } = {}) {
  const problems = [];
  for (const { bin, since } of spec ?? []) {
    const out = probe(bin);
    if (out === null) {
      problems.push({ bin, since: since ?? null, have: null, reason: "missing" });
      continue;
    }
    if (!since) continue;
    const have = parseBinaryVersion(out);
    if (have === null || compareVersions(have, since) < 0) {
      problems.push({ bin, since, have: have === null ? null : have, reason: have === null ? "missing" : "old" });
    }
  }
  return problems;
}

export function describeHost(name, problems) {
  return problems.map(({ bin, since, have, reason }) => {
    if (reason === "missing") {
      return `${name} needs ${bin} on PATH — install it and run the command again`;
    }
    return `${name} needs ${bin} >= ${since} on PATH (found ${have})`;
  }).join("; ");
}
