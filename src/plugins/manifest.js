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
// refusal, so parse with a small strict reader that rejects duplicates.
export function parseJsonStrict(text, label = "manifest") {
  let i = 0;
  const fail = (message) => { throw new Error(`${label}: ${message} at offset ${i}`); };
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  function parseString() {
    if (text[i] !== '"') fail("expected string");
    const start = i;
    i++;
    let escaped = false;
    while (i < text.length) {
      const ch = text[i];
      if (escaped) { escaped = false; i++; continue; }
      if (ch === "\\") { escaped = true; i++; continue; }
      if (ch === '"') {
        i++;
        try { return JSON.parse(text.slice(start, i)); } catch { fail("invalid string"); }
      }
      if (ch < " ") fail("control character in string");
      i++;
    }
    fail("unterminated string");
  }
  function parseNumber() {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (!match) fail("invalid number");
    i += match[0].length;
    return Number(match[0]);
  }
  function parseValue() {
    ws();
    const ch = text[i];
    if (ch === '"') return parseString();
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (text.startsWith("true", i)) { i += 4; return true; }
    if (text.startsWith("false", i)) { i += 5; return false; }
    if (text.startsWith("null", i)) { i += 4; return null; }
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    fail("unexpected token");
  }
  function define(obj, key, value) {
    Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  }
  function parseObject() {
    i++;
    const obj = {};
    ws();
    if (text[i] === "}") { i++; return obj; }
    for (;;) {
      ws();
      if (text[i] !== '"') fail("expected object key");
      const key = parseString();
      if (Object.prototype.hasOwnProperty.call(obj, key)) fail(`duplicate key ${JSON.stringify(key)}`);
      ws();
      if (text[i] !== ":") fail("expected ':'");
      i++;
      define(obj, key, parseValue());
      ws();
      if (text[i] === ",") { i++; continue; }
      if (text[i] === "}") { i++; return obj; }
      fail("expected ',' or '}'");
    }
  }
  function parseArray() {
    i++;
    const arr = [];
    ws();
    if (text[i] === "]") { i++; return arr; }
    for (;;) {
      arr.push(parseValue());
      ws();
      if (text[i] === ",") { i++; continue; }
      if (text[i] === "]") { i++; return arr; }
      fail("expected ',' or ']'");
    }
  }
  ws();
  const value = parseValue();
  ws();
  if (i !== text.length) fail("trailing data");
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
