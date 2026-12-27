// doctor.js — fault-tolerant diagnosis and opt-in repair of manifest plugin
// pins. It reads package metadata and static exported versions, never calls
// register() and never opens the store. npm runs only under --fix, with the
// install target and exact pinned spec as literal argv.

import fs from "node:fs";
import os from "node:os";
import { currentHome } from "../home.js";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { VERSION } from "../version.js";
import { resolveDbPath } from "../store/paths.js";
import {
  defaultManifestPath,
  readManifestFile,
  readPackageMetadata,
  staticExportedVersion,
  coreDependencyVersion,
} from "./manifest.js";

const execFileAsync = promisify(execFile);
const INSTALL_TIMEOUT_MS = 120_000;

function redactError(text, env = {}) {
  let out = String(text ?? "");
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value !== "string" || value.length < 8) continue;
    if (!/(TOKEN|SECRET|KEY|PASSWORD)/i.test(key)) continue;
    out = out.split(value).join("[REDACTED]");
  }
  return out.slice(0, 500);
}

function readManifestForDoctor({ home, manifestPath, fsImpl }) {
  const check = {
    kind: "manifest",
    path: manifestPath,
    ok: true,
    status: "ok",
    exists: false,
    entries: [],
    error: null,
  };
  try {
    const manifest = readManifestFile({ home, manifestPath, fsImpl });
    check.exists = manifest.exists;
    check.entries = manifest.entries.map((e) => e.spec);
    return { check, entries: manifest.entries };
  } catch (err) {
    check.ok = false;
    check.status = "invalid";
    check.error = String(err?.message ?? err);
    return { check, entries: [] };
  }
}

function entryCheckSkeleton(entry) {
  return {
    kind: "plugin", spec: entry.spec, packageDir: entry.packageDir, absolute: entry.absolute,
    declaredVersion: entry.pin, installedVersion: null, exportedVersion: null,
    coreDependencyVersion: null, entryFile: null, status: "ok", ok: true, error: null,
  };
}

function packageMetaFailure(entry, meta) {
  if (!meta.exists || meta.error === "missing" || meta.error === "missing package.json") {
    return {
      status: entry.absolute ? "manual-path" : "missing",
      error: meta.error === "missing legacy" ? meta.error : `package not installed at ${entry.packageDir}`,
    };
  }
  if (meta.error) {
    return { status: entry.absolute ? "manual-path" : "invalid-package", error: meta.error };
  }
  return null;
}

function versionFailure({ entry, pkg, check, coreVersion, fsImpl }) {
  let failure = null;
  if (!entry.absolute && pkg.name !== entry.spec) {
    failure = { status: "invalid-package", error: `package.json name ${JSON.stringify(pkg.name)} does not match ${entry.spec}` };
  } else if (pkg.version !== entry.pin) {
    failure = { status: entry.absolute ? "manual-path" : "version-mismatch", error: `installed ${pkg.version} != declared pin ${entry.pin}` };
  }
  if (!failure && check.coreDependencyVersion !== coreVersion) {
    failure = {
      status: "core-mismatch",
      error: `requires @igorjpimenta/winch ${check.coreDependencyVersion ?? "(undeclared)"}, running core is ${coreVersion}`,
    };
  }
  if (!failure) {
    if (!fsImpl.existsSync(check.entryFile)) {
      failure = { status: "invalid-package", error: `entry point ${check.entryFile} does not exist` };
    } else {
      const exported = staticExportedVersion(check.entryFile, { fsImpl });
      check.exportedVersion = exported;
      if (exported !== null && exported !== entry.pin) {
        failure = { status: "version-mismatch", error: `exported version ${exported} != declared pin ${entry.pin}` };
      }
    }
  }
  return failure;
}

function finalizePluginCheck({ entry, check, failure }) {
  if (entry.absolute) {
    check.status = "manual-path";
    check.ok = !failure;
    check.error = failure ? `${failure.error}; update the checkout or the manifest pin` : null;
    return check;
  }
  if (failure) {
    check.status = failure.status;
    check.ok = false;
    check.error = failure.error;
  }
  return check;
}

function checkPluginEntry(entry, { coreVersion, fsImpl }) {
  const check = entryCheckSkeleton(entry);
  const meta = readPackageMetadata(entry.packageDir, { fsImpl });
  const metaFailure = packageMetaFailure(entry, meta);
  if (metaFailure) {
    check.ok = false;
    check.status = metaFailure.status;
    check.error = metaFailure.error;
    return check;
  }
  const { pkg, entryFile } = meta;
  check.installedVersion = pkg.version;
  check.coreDependencyVersion = coreDependencyVersion(pkg);
  check.entryFile = entryFile;
  const failure = versionFailure({ entry, pkg, check, coreVersion, fsImpl });
  return finalizePluginCheck({ entry, check, failure });
}

async function diagnosePlugin(exported, { env, dbPath }) {
  try {
    return { info: await exported.diagnose({ env, dbPath }) };
  } catch (err) {
    return { error: String(err?.message ?? err) };
  }
}

function credentialFailure(entry, exported, error) {
  return {
    kind: "credential", spec: entry.spec,
    plugin: typeof exported.name === "string" ? exported.name : null,
    status: "diagnose-failed", ok: false, disabled: null,
    reason: "diagnose_failed", error,
  };
}
// Credential state is a diagnostic, not a repair gate: report disabled
// reasons without failing doctor or --fix, which only repairs versions.
function credentialStatus(entry, exported, info, disabled) {
  return {
    kind: "credential", spec: entry.spec,
    plugin: typeof exported.name === "string" ? exported.name : null,
    status: disabled ? "disabled" : "ok", ok: true, disabled,
    reason: disabled ? String(info.reason ?? "disabled") : null,
    connected: info.connected === true,
  };
}
async function credentialCheck(entry, check, { env, dbPath }) {
  if (!check.ok || !check.entryFile) return null;
  let mod;
  try {
    mod = await import(pathToFileURL(check.entryFile).href);
  } catch (err) {
    check.ok = false;
    check.status = "invalid-package";
    check.error = `import failed: ${String(err?.message ?? err)}`;
    return null;
  }
  const exported = mod.default !== undefined ? mod.default : mod;
  if (!exported || typeof exported.diagnose !== "function") return null;
  const { info, error } = await diagnosePlugin(exported, { env, dbPath });
  if (error) return credentialFailure(entry, exported, error);
  if (!info || typeof info !== "object") return null;
  const disabled = info.disabled === true;
  return credentialStatus(entry, exported, info, disabled);
}

async function collectChecks({ home, manifestPath, coreVersion, env, dbPath, fsImpl }) {
  const manifest = readManifestForDoctor({ home, manifestPath, fsImpl });
  if (!manifest.check.ok) return { manifest, entries: [], checks: [manifest.check] };
  const pluginChecks = manifest.entries.map((entry) => checkPluginEntry(entry, { coreVersion, fsImpl }));
  const credentials = [];
  for (let i = 0; i < manifest.entries.length; i++) {
    const cred = await credentialCheck(manifest.entries[i], pluginChecks[i], { env, dbPath });
    if (cred) credentials.push(cred);
  }
  return {
    manifest,
    entries: manifest.entries,
    checks: [manifest.check, ...pluginChecks, ...credentials],
  };
}

export async function runDoctor({
  home = currentHome(),
  manifestPath = defaultManifestPath(home),
  coreVersion = VERSION,
  env = process.env,
  dbPath = resolveDbPath({ env, home }),
  fix = false,
  fsImpl = fs,
  execFileImpl = execFileAsync,
  timeoutMs = INSTALL_TIMEOUT_MS,
} = {}) {
  let state = await collectChecks({ home, manifestPath, coreVersion, env, dbPath, fsImpl });
  let initialPluginChecks = new Map(
    state.checks.filter((c) => c.kind === "plugin").map((c) => [c.spec, { ...c }]),
  );
  let fixed = [];
  let unresolved = [];
  if (fix) {
    ({ state, fixed, unresolved } = await fixImpl.applyPluginFix({
      home, manifestPath, coreVersion, env, dbPath, fsImpl, execFileImpl, timeoutMs, state, initialPluginChecks,
    }));
  }
  const ok = state.checks.every((c) => c.ok);
  const result = { coreVersion, ok, checks: state.checks };
  if (fix) {
    result.fixed = fixed;
    result.unresolved = unresolved;
  }
  return result;
}

function npmInstallArgs(home, entry) {
  const prefix = path.join(home, ".winch");
  return [
    "install", "--prefix", prefix, "--no-save", "--package-lock=false",
    "--ignore-scripts", "--no-audit", "--no-fund", `${entry.spec}@${entry.pin}`,
  ];
}

function markInstallErrors(state, installErrors) {
  for (const check of state.checks) {
    if (check.kind === "plugin" && installErrors.has(check.spec)) {
      check.installError = installErrors.get(check.spec);
      check.ok = false;
    }
  }
}

// Recompute fixed from each attempted entry's final plugin state.
function recomputeFixed(attempted, initialPluginChecks, state) {
  const fixed = [];
  for (const spec of attempted) {
    const before = initialPluginChecks.get(spec);
    const after = state.checks.find((c) => c.kind === "plugin" && c.spec === spec);
    if (!before?.ok && after?.ok) fixed.push(spec);
  }
  return fixed;
}
function tagUnresolvedInstallErrors(state, installErrors) {
  for (const check of state.checks) {
    if (!check.ok && check.kind === "plugin" && installErrors.has(check.spec)) {
      check.installError = installErrors.get(check.spec);
    }
  }
}

const fixImpl = {
  async applyPluginFix({ home, manifestPath, coreVersion, env, dbPath, fsImpl, execFileImpl, timeoutMs, state, initialPluginChecks }) {
    const installErrors = new Map(), attempted = new Set();
    if (state.manifest.check.ok) {
      const eligible = state.checks
        .filter((c) => c.kind === "plugin" && !c.absolute && (c.status === "missing" || c.status === "version-mismatch"))
        .map((c) => state.entries.find((e) => e.spec === c.spec))
        .filter(Boolean);
      for (const entry of eligible) {
        if (attempted.has(entry.spec)) continue;
        attempted.add(entry.spec);
        const args = npmInstallArgs(home, entry);
        try {
          await execFileImpl("npm", args, {
            timeout: timeoutMs,
            maxBuffer: 1024 * 1024,
            env: { ...process.env, ...env },
          });
        } catch (err) {
          const detail = err?.stderr || err?.stdout || err?.message || err;
          installErrors.set(entry.spec, redactError(detail, { ...process.env, ...env }));
        }
        state = await collectChecks({ home, manifestPath, coreVersion, env, dbPath, fsImpl });
        markInstallErrors(state, installErrors);
      }
    }
    const fixed = recomputeFixed(attempted, initialPluginChecks, state);
    tagUnresolvedInstallErrors(state, installErrors);
    const unresolved = state.checks.filter((c) => !c.ok);
    return { state, fixed, unresolved };
  },
};
