// check-style.mjs — enforce the changed-line rules from .agents/rules/:
// process.env knob outside config, SQL outside src/store/, file ≤ 300 lines
// (placement-forced singletons exempt), empty catch, history comments.
// Diff-based: only lines added since --base are checked, so pre-existing
// code never fails it. Usage: node scripts/check-style.mjs [--base <ref>]

import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ENV_OK = new Set(["src/config.js", "src/home.js"]);
// Placement makes these the only home (code-standards §File size).
const SIZE_EXEMPT = new Set(["src/tools/definitions.js", "src/store/schema.js"]);
const MAX_FILE_LINES = 300;

const SQL = /\bprepare\s*\(|\bSELECT\b|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b/i;
const EMPTY_CATCH = /catch\s*\{\s*\}/;
const HISTORY = /\/\/.*\b(?:fixes|closes|resolves|reverts?)\s+#\d+\b|\/\/.*\bpreviously\b/i;

export function checkAddedLine(file, text) {
  const findings = [];
  if (!file.startsWith("src/") && !file.startsWith("plugins/")) return findings;
  if (/\bprocess\.env\b/.test(text) && !ENV_OK.has(file))
    findings.push("process.env outside src/config.js (config knobs are SPEC entries)");
  // Plugin packages own their own stores; the core invariant is src/-wide.
  if (file.startsWith("src/") && !file.startsWith("src/store/") && SQL.test(text))
    findings.push("SQL outside src/store/");
  if (EMPTY_CATCH.test(text)) findings.push("empty catch (log, continue, and say why in a comment)");
  if (HISTORY.test(text)) findings.push("history comment (belongs in the commit message)");
  return findings;
}

export function checkFileSize(file, baseLines, headLines) {
  if (SIZE_EXEMPT.has(file)) return [];
  if (headLines > MAX_FILE_LINES && (baseLines === null || headLines > baseLines))
    return [`grew to ${headLines} lines (limit ${MAX_FILE_LINES}; extract or use the measurement command)`];
  return [];
}

// New source files ship their mirrored unit test in the same change — the
// check-unit-mirrors gate only catches orphan tests, never missing ones.
export function checkMissingMirror(file, status, changedTestFiles) {
  if (!/^[ARC]/.test(status)) return []; // only added/renamed source needs a new mirror
  if (!(file.startsWith("src/") || file.startsWith("plugins/"))) return [];
  if (!file.endsWith(".js") && !file.endsWith(".mjs")) return [];
  const mirror = `test/unit/${file.replace(/\.m?js$/, "")}.test.js`;
  if (changedTestFiles.has(mirror)) return [];
  return [`no mirrored unit test in this change (${mirror}) — test/AGENTS.md mirror policy`];
}

export function parseAddedLines(diffText) {
  const map = new Map();
  let current = null;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+++ b/")) {
      current = line.slice(6);
      continue;
    }
    if (current === null || line.startsWith("@@")) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      if (!map.has(current)) map.set(current, []);
      map.get(current).push(line.slice(1));
    }
  }
  return map;
}

function git(args) {
  // stderr piped (not inherited): a missing ref is a caught condition in
  // lineCount, and git's "fatal:" must not pollute the finding output.
  // maxBuffer: a full-repo diff runs into megabytes; the 1MB default would
  // SIGTERM the gate mid-run on a large PR instead of returning a verdict.
  return execFileSync("git", args, { cwd: process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}

// Newline count, not split length: a newline-terminated file has a phantom
// trailing element that would count a 300-line file as 301. Matches the
// rules' own measurement (`wc -l`, code-standards §File size).
export function countLines(text) {
  return text.match(/\n/g)?.length ?? 0;
}

function lineCount(ref, file) {
  try {
    return countLines(git(["show", `${ref}:${file}`]));
  } catch {
    return null; // file absent at that ref (added, deleted, or renamed)
  }
}

function sizeFindings(file, status, base) {
  if (!(file.startsWith("src/") || file.startsWith("plugins/"))) return [];
  if (!file.endsWith(".js") && !file.endsWith(".mjs")) return [];
  const headLines = lineCount("HEAD", file);
  if (headLines === null) return [];
  return checkFileSize(file, lineCount(base, file), headLines);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const baseAt = argv.indexOf("--base");
  const base = baseAt >= 0 ? argv[baseAt + 1] : "origin/main";

  let nameStatus;
  try {
    nameStatus = git(["diff", "--name-status", `${base}..HEAD`]).trim();
  } catch {
    console.error(`FAIL: cannot resolve base ref ${base} (needs a full checkout, fetch-depth: 0)`);
    process.exit(1);
  }
  if (!nameStatus) {
    console.log("ok: style (no changed files)");
    process.exit(0);
  }

  const findings = [];
  const added = parseAddedLines(git(["diff", "--unified=0", `${base}..HEAD`]));
  const changedTests = new Set(
    nameStatus
      .split("\n")
      .map((row) => row.split("\t"))
      .filter((parts) => !parts[0].startsWith("D") && parts[parts.length - 1].startsWith("test/"))
      .map((parts) => parts[parts.length - 1]),
  );
  for (const [file, lines] of added) {
    lines.forEach((text) => {
      for (const msg of checkAddedLine(file, text)) {
        findings.push(`${file}: ${msg}: ${text.trim().slice(0, 120)}`);
      }
    });
  }

  for (const row of nameStatus.split("\n")) {
    const parts = row.split("\t");
    const status = parts[0];
    const file = parts[parts.length - 1];
    if (!file) continue;
    const mirror = /^[ARC]/.test(status) ? checkMissingMirror(file, status, changedTests) : [];
    for (const msg of [...mirror, ...sizeFindings(file, status, base)]) {
      findings.push(`${file}: ${msg}`);
    }
  }

  if (findings.length) {
    for (const finding of findings) console.error(`FAIL: ${finding}`);
    process.exit(1);
  }
  console.log(`ok: style (${added.size} changed files checked against ${base})`);
}
