// manifest.js — fixed ~/.winch/plugins.json reader, exact-version validation
// and package metadata resolution. Strict loading and doctor share this parser.

import fs from "node:fs";
import os from "node:os";
import { currentHome } from "../home.js";
import path from "node:path";

export const MANIFEST_VERSION_RE = /^(?:19|20)\d{2}\.(?:[1-9]|1[0-2])\.(?:[1-9]|[12]\d|3[01])(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

export function defaultManifestPath(home = currentHome()) {
  return path.join(home, ".winch", "plugins.json");
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbsoluteSpec(spec) {
  return path.isAbsolute(spec);
}

function isPackageSpec(spec) {
  return PACKAGE_NAME_RE.test(spec) && !spec.includes("..");
}

// JSON.parse silently keeps the last duplicate key; a manifest typo must be a
// refusal, so parse with a small strict reader that rejects duplicates. The
// reader is a cursor object (`p.i` advances across every helper); errors all
// report the same offset the cursor sits at when they fire.

function makeParser(text, label) {
  const p = { text, label, i: 0 };
  p.fail = (message) => { throw new Error(`${p.label}: ${message} at offset ${p.i}`); };
  return p;
}

function skipWs(p) {
  while (p.i < p.text.length && /\s/.test(p.text[p.i])) p.i++;
}

function parseString(p) {
  if (p.text[p.i] !== '"') p.fail("expected string");
  const start = p.i;
  p.i++;
  let escaped = false;
  while (p.i < p.text.length) {
    const ch = p.text[p.i];
    if (escaped) { escaped = false; p.i++; continue; }
    if (ch === "\\") { escaped = true; p.i++; continue; }
    if (ch === '"') {
      p.i++;
      try { return JSON.parse(p.text.slice(start, p.i)); } catch { p.fail("invalid string"); }
    }
    if (ch < " ") p.fail("control character in string");
    p.i++;
  }
  p.fail("unterminated string");
}

function parseNumber(p) {
  const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(p.text.slice(p.i));
  if (!match) p.fail("invalid number");
  p.i += match[0].length;
  return Number(match[0]);
}

function parseValue(p) {
  skipWs(p);
  const ch = p.text[p.i];
  if (ch === '"') return parseString(p);
  if (ch === "{") return parseObject(p);
  if (ch === "[") return parseArray(p);
  if (p.text.startsWith("true", p.i)) { p.i += 4; return true; }
  if (p.text.startsWith("false", p.i)) { p.i += 5; return false; }
  if (p.text.startsWith("null", p.i)) { p.i += 4; return null; }
  if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber(p);
  p.fail("unexpected token");
}

function define(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function parseObject(p) {
  p.i++;
  const obj = {};
  skipWs(p);
  if (p.text[p.i] === "}") { p.i++; return obj; }
  for (;;) {
    skipWs(p);
    if (p.text[p.i] !== '"') p.fail("expected object key");
    const key = parseString(p);
    if (Object.prototype.hasOwnProperty.call(obj, key)) p.fail(`duplicate key ${JSON.stringify(key)}`);
    skipWs(p);
    if (p.text[p.i] !== ":") p.fail("expected ':'");
    p.i++;
    define(obj, key, parseValue(p));
    skipWs(p);
    if (p.text[p.i] === ",") { p.i++; continue; }
    if (p.text[p.i] === "}") { p.i++; return obj; }
    p.fail("expected ',' or '}'");
  }
}

function parseArray(p) {
  p.i++;
  const arr = [];
  skipWs(p);
  if (p.text[p.i] === "]") { p.i++; return arr; }
  for (;;) {
    arr.push(parseValue(p));
    skipWs(p);
    if (p.text[p.i] === ",") { p.i++; continue; }
    if (p.text[p.i] === "]") { p.i++; return arr; }
    p.fail("expected ',' or ']'");
  }
}

export function parseJsonStrict(text, label = "manifest") {
  const p = makeParser(text, label);
  skipWs(p);
  const value = parseValue(p);
  skipWs(p);
  if (p.i !== text.length) p.fail("trailing data");
  return value;
}

export function validateManifest(value, manifestPath = "plugins.json", { home = currentHome() } = {}) {
  if (!isPlainObject(value)) {
    throw new Error(`${manifestPath}: manifest must be a JSON object`);
  }
  if (!Object.prototype.hasOwnProperty.call(value, "plugins") || !isPlainObject(value.plugins)) {
    throw new Error(`${manifestPath}: "plugins" must be a JSON object mapping package or absolute path to an exact version`);
  }
  const entries = [];
  for (const [spec, pin] of Object.entries(value.plugins)) {
    if (typeof spec !== "string" || spec.trim() === "" || spec !== spec.trim()) {
      throw new Error(`${manifestPath}: plugin key must be a non-empty package name or absolute path`);
    }
    if (typeof pin !== "string" || !MANIFEST_VERSION_RE.test(pin)) {
      throw new Error(`${manifestPath}: plugin ${JSON.stringify(spec)} pin must be an exact CalVer version (YYYY.M.D[-prerelease]), got ${JSON.stringify(pin)}`);
    }
    const absolute = isAbsoluteSpec(spec);
    if (!absolute && !isPackageSpec(spec)) {
      throw new Error(`${manifestPath}: plugin ${JSON.stringify(spec)} must be a package name or absolute path`);
    }
    entries.push({
      spec,
      pin,
      absolute,
      packageDir: absolute ? path.resolve(spec) : path.join(home, ".winch", "node_modules", ...spec.split("/")),
    });
  }
  return entries;
}

export function readManifestFile({
  home = currentHome(),
  manifestPath = defaultManifestPath(home),
  fsImpl = fs,
} = {}) {
  const resolvedPath = manifestPath;
  if (!fsImpl.existsSync(resolvedPath)) {
    return { path: resolvedPath, exists: false, entries: [], value: null };
  }
  let text;
  try {
    text = fsImpl.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    throw new Error(`${resolvedPath}: cannot read manifest: ${err?.message ?? err}`);
  }
  const value = parseJsonStrict(text, resolvedPath);
  const entries = validateManifest(value, resolvedPath, { home });
  return { path: resolvedPath, exists: true, entries, value };
}

function exportedRootTarget(exportsField) {
  if (typeof exportsField === "string") return exportsField;
  if (!isPlainObject(exportsField)) return null;
  if (Object.prototype.hasOwnProperty.call(exportsField, ".")) {
    return exportedRootTarget(exportsField["."]);
  }
  if (Object.prototype.hasOwnProperty.call(exportsField, "import")) return exportedRootTarget(exportsField.import);
  if (Object.prototype.hasOwnProperty.call(exportsField, "default")) return exportedRootTarget(exportsField.default);
  return null;
}

export function resolveEntryFile(packageDir, pkg, fsImpl = fs) {
  let relative = null;
  if (pkg && pkg.exports !== undefined) {
    const target = exportedRootTarget(pkg.exports);
    if (typeof target === "string") relative = target;
  }
  if (!relative && pkg && typeof pkg.main === "string" && pkg.main.trim() !== "") relative = pkg.main;
  if (!relative) relative = "index.js";
  return path.resolve(packageDir, relative);
}

export function readPackageMetadata(packageDir, { fsImpl = fs } = {}) {
  const packageJsonPath = path.join(packageDir, "package.json");
  if (!fsImpl.existsSync(packageDir)) {
    return { packageDir, packageJsonPath, exists: false, pkg: null, error: "missing" };
  }
  if (!fsImpl.existsSync(packageJsonPath)) {
    return { packageDir, packageJsonPath, exists: false, pkg: null, error: "missing package.json" };
  }
  let pkg;
  try {
    pkg = JSON.parse(fsImpl.readFileSync(packageJsonPath, "utf8"));
  } catch (err) {
    return { packageDir, packageJsonPath, exists: true, pkg: null, error: `invalid package.json: ${err?.message ?? err}` };
  }
  if (!isPlainObject(pkg) || typeof pkg.name !== "string" || pkg.name.trim() === "" ||
      typeof pkg.version !== "string" || !MANIFEST_VERSION_RE.test(pkg.version)) {
    return { packageDir, packageJsonPath, exists: true, pkg: isPlainObject(pkg) ? pkg : null, error: "invalid package.json name/version" };
  }
  return {
    packageDir,
    packageJsonPath,
    exists: true,
    pkg,
    entryFile: resolveEntryFile(packageDir, pkg, fsImpl),
    error: null,
  };
}

// Static metadata only: doctor reads the literal version export without
// importing plugin code, so a malformed or mismatched package is never run.
export function staticExportedVersion(entryFile, { fsImpl = fs } = {}) {
  try {
    if (!fsImpl.existsSync(entryFile)) return null;
    const source = fsImpl.readFileSync(entryFile, "utf8");
    const named = /export\s+const\s+version\s*=\s*["']([^"']+)["']/.exec(source);
    if (named) return named[1];
    const legacy = /\bversion\s*:\s*["']([^"']+)["']/.exec(source);
    return legacy ? legacy[1] : null;
  } catch {
    return null;
  }
}

export function coreDependencyVersion(pkg) {
  if (!isPlainObject(pkg) || !isPlainObject(pkg.dependencies)) return null;
  const dep = pkg.dependencies["@igorjpimenta/winch"];
  return typeof dep === "string" ? dep : null;
}
