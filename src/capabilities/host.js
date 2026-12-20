// External binaries a capability shells out to, declared per capability and
// checked by the enable preflight: the obvious implementation (discover the
// gap at verb time) turns a missing dependency into a bare mid-verb ENOENT.

import { execFileSync } from "node:child_process";

// Only "x.y.z" counts: a two-component or garbage line is as good as absent,
// because nothing downstream can compare against it.
export function parseBinaryVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""));
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

export function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  }
  return 0;
}

// The spawn layer resolves ".exe" on Windows, so a missing binary, an
// unresolvable one and a "--version" failure all read the same: the host
// does not have a usable dependency.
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
