// loader.js — strict fixed-manifest plugin loader. Structural, version,
// import and registration-contract failures throw before the store opens.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { VERSION } from "../version.js";
import { currentHome } from "../home.js";
import { CAPABILITIES } from "../capabilities/index.js";
import {
  defaultManifestPath,
  isPlainObject,
  readManifestFile,
  readPackageMetadata,
  coreDependencyVersion,
} from "./manifest.js";

const PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const COMMAND_NAMESPACE_RE = /^[a-z0-9][a-z0-9_-]*$/;
const VERB_CLASSES = Object.freeze(["read", "bind", "prepare", "admin"]);

function validateMigrations(list, pluginName) {
  if (!Array.isArray(list)) throw new Error(`${pluginName}: registerMigrations expects an array`);
  const seen = new Set();
  for (const migration of list) {
    if (!isPlainObject(migration)) throw new Error(`${pluginName}: migration must be { id, sql }`);
    if (typeof migration.id !== "string" || migration.id.trim() === "") {
      throw new Error(`${pluginName}: migration id must be a non-empty string`);
    }
    if (typeof migration.sql !== "string" || migration.sql.trim() === "") {
      throw new Error(`${pluginName}: migration ${JSON.stringify(migration.id)} sql must be a non-empty string`);
    }
    if (seen.has(migration.id)) throw new Error(`${pluginName}: duplicate migration id ${JSON.stringify(migration.id)}`);
    seen.add(migration.id);
  }
}

const RISK_KEYS = new Set(["humanReview", "flags", "flagArgs", "when", "unless"]);

function validateRiskCondition(pluginName, target, verb, field, condition) {
  if (!isPlainObject(condition)) {
    throw new Error(`${pluginName}: ${target}.${verb} risk.${field} must be an object`);
  }
  if (Object.keys(condition).some((key) => !["arg", "equals"].includes(key))) {
    throw new Error(`${pluginName}: ${target}.${verb} risk.${field} has an unknown key`);
  }
  if (typeof condition.arg !== "string" || condition.arg.trim() === "") {
    throw new Error(`${pluginName}: ${target}.${verb} risk.${field}.arg must be a non-empty string`);
  }
  if (!Object.prototype.hasOwnProperty.call(condition, "equals")) {
    throw new Error(`${pluginName}: ${target}.${verb} risk.${field}.equals is required`);
  }
}

function validateRiskMeta(pluginName, target, verb, risk) {
  // An unannotated verb loads, but the approval classifier treats it as
  // unclassified and routes it to a human; validation only rejects malformed
  // declarations.
  if (risk === undefined) return;
  if (!isPlainObject(risk)) throw new Error(`${pluginName}: ${target}.${verb} risk must be an object`);
  for (const key of Object.keys(risk)) {
    if (!RISK_KEYS.has(key)) {
      throw new Error(`${pluginName}: ${target}.${verb} risk has unknown key ${JSON.stringify(key)}`);
    }
  }
  if (typeof risk.humanReview !== "boolean") {
    throw new Error(`${pluginName}: ${target}.${verb} risk.humanReview must be a boolean`);
  }
  for (const field of ["flags", "flagArgs"]) {
    if (risk[field] === undefined) continue;
    if (!Array.isArray(risk[field]) || risk[field].some((v) => typeof v !== "string" || v.trim() === "")) {
      throw new Error(`${pluginName}: ${target}.${verb} risk.${field} must be a list of non-empty strings`);
    }
  }
  for (const field of ["when", "unless"]) {
    if (risk[field] !== undefined) validateRiskCondition(pluginName, target, verb, field, risk[field]);
  }
}

function validateVerbMeta(pluginName, target, verb, meta) {
  if (!isPlainObject(meta)) throw new Error(`${pluginName}: ${target}.${verb} metadata must be an object`);
  if (!VERB_CLASSES.includes(meta.class)) {
    throw new Error(`${pluginName}: ${target}.${verb} class must be one of ${VERB_CLASSES.join(", ")}`);
  }
  if (typeof meta.network !== "boolean") {
    throw new Error(`${pluginName}: ${target}.${verb} network must be a boolean`);
  }
  if (typeof meta.summary !== "string" || meta.summary.trim() === "") {
    throw new Error(`${pluginName}: ${target}.${verb} summary must be a non-empty string`);
  }
  if (!isPlainObject(meta.args)) {
    throw new Error(`${pluginName}: ${target}.${verb} args must be a JSON Schema object`);
  }
  validateRiskMeta(pluginName, target, verb, meta.risk);
}

function makeRegistrationApi({
  pluginName,
  coreVersion,
  pluginInfo,
  pluginMigrations,
  pluginCommands,
  pluginTasks,
  extensions,
  allCommands,
  allTasks,
}) {
  return {
    coreVersion,
    pluginInfo,
    registerMigrations(list) {
      validateMigrations(list, pluginName);
      pluginMigrations.push(...list.map((m) => ({ id: m.id, sql: m.sql })));
    },
    extendCapability(target, extension) {
      if (typeof target !== "string" || !CAPABILITIES[target]) {
        throw new Error(`${pluginName}: extendCapability targets unknown capability ${JSON.stringify(target)}`);
      }
      if (!isPlainObject(extension)) {
        throw new Error(`${pluginName}: extendCapability(${target}) expects an object`);
      }
      for (const key of Object.keys(extension)) {
        if (!["verbs", "actions", "read"].includes(key)) {
          throw new Error(`${pluginName}: extendCapability(${target}) unknown key ${JSON.stringify(key)}`);
        }
      }
      const targetState = extensions.get(target) ?? { verbs: {}, actions: {}, reads: [] };
      const coreVerbs = CAPABILITIES[target].meta?.verbs ?? {};
      const verbs = extension.verbs ?? {};
      const actions = extension.actions ?? {};
      if (!isPlainObject(verbs)) throw new Error(`${pluginName}: extendCapability(${target}).verbs must be an object`);
      if (!isPlainObject(actions)) throw new Error(`${pluginName}: extendCapability(${target}).actions must be an object`);
      const pendingVerbs = {};
      for (const [verb, meta] of Object.entries(verbs)) {
        if (!verb || verb.trim() === "") throw new Error(`${pluginName}: ${target} verb name must be non-empty`);
        if (Object.prototype.hasOwnProperty.call(coreVerbs, verb) || Object.prototype.hasOwnProperty.call(targetState.verbs, verb)) {
          throw new Error(`${pluginName}: duplicate verb ${target}.${verb}`);
        }
        validateVerbMeta(pluginName, target, verb, meta);
        if (typeof actions[verb] !== "function") {
          throw new Error(`${pluginName}: ${target}.${verb} has no action handler`);
        }
        pendingVerbs[verb] = meta;
      }
      for (const [verb, handler] of Object.entries(actions)) {
        if (!Object.prototype.hasOwnProperty.call(verbs, verb)) {
          throw new Error(`${pluginName}: ${target}.${verb} action has no declared verb`);
        }
        if (typeof handler !== "function") throw new Error(`${pluginName}: ${target}.${verb} action must be a function`);
      }
      for (const verb of Object.keys(pendingVerbs)) {
        targetState.verbs[verb] = pendingVerbs[verb];
        targetState.actions[verb] = actions[verb];
      }
      if (extension.read !== undefined) {
        if (typeof extension.read !== "function") {
          throw new Error(`${pluginName}: extendCapability(${target}).read must be a function`);
        }
        targetState.reads.push(extension.read);
      }
      extensions.set(target, targetState);
    },
    registerCommands(namespace, handler) {
      if (typeof namespace !== "string" || !COMMAND_NAMESPACE_RE.test(namespace)) {
        throw new Error(`${pluginName}: command namespace must match ${COMMAND_NAMESPACE_RE}`);
      }
      if (typeof handler !== "function") throw new Error(`${pluginName}: command ${namespace} handler must be a function`);
      if (allCommands.has(namespace)) {
        throw new Error(`${pluginName}: duplicate plugin command namespace ${JSON.stringify(namespace)}`);
      }
      allCommands.set(namespace, { pluginName, handler });
      pluginCommands.set(namespace, handler);
    },
    registerServerTask(name, start) {
      if (typeof name !== "string" || name.trim() === "") {
        throw new Error(`${pluginName}: server task name must be non-empty`);
      }
      if (typeof start !== "function") throw new Error(`${pluginName}: server task ${name} start must be a function`);
      if (allTasks.has(name)) throw new Error(`${pluginName}: duplicate server task ${JSON.stringify(name)}`);
      allTasks.set(name, { pluginName, start });
      pluginTasks.set(name, start);
    },
  };
}

function initialPlan({ manifest, coreVersion }) {
  return {
    manifestPath: manifest.path, manifestExists: manifest.exists, coreVersion,
    plugins: [], extensions: new Map(), commands: new Map(), serverTasks: new Map(),
  };
}

function readEntryPackage({ entry, manifest, coreVersion, fsImpl }) {
  const meta = readPackageMetadata(entry.packageDir, { fsImpl });
  if (!meta.exists || meta.error === "missing" || meta.error === "missing package.json") {
    throw new Error(`plugin ${entry.spec}: not found at ${entry.packageDir} — install it or run winch doctor --fix (manifest ${manifest.path})`);
  }
  if (meta.error) throw new Error(`plugin ${entry.spec}: ${meta.error} (${meta.packageJsonPath})`);
  const { pkg, entryFile } = meta;
  if (!entry.absolute && pkg.name !== entry.spec) {
    throw new Error(`plugin ${entry.spec}: package.json name ${JSON.stringify(pkg.name)} does not match the manifest key (${manifest.path})`);
  }
  if (pkg.version !== entry.pin) {
    throw new Error(`plugin ${entry.spec}: installed version ${pkg.version} does not match manifest pin ${entry.pin} — run winch doctor --fix (${manifest.path})`);
  }
  const depVersion = coreDependencyVersion(pkg);
  if (depVersion !== coreVersion) {
    throw new Error(`plugin ${entry.spec}: requires @igorjpimenta/winch ${depVersion ?? "(undeclared)"}, running core is ${coreVersion} — core dependency differs from running core`);
  }
  if (!fsImpl.existsSync(entryFile)) throw new Error(`plugin ${entry.spec}: entry point ${entryFile} does not exist`);
  return meta;
}

async function importPluginEntry({ entry, entryFile }) {
  let module;
  try {
    module = await import(pathToFileURL(entryFile).href);
  } catch (err) {
    throw new Error(`plugin ${entry.spec}: import failed: ${err?.message ?? err}`);
  }
  const exported = module.default !== undefined ? module.default : module;
  if (!isPlainObject(exported)) {
    throw new Error(`plugin ${entry.spec}: invalid plugin export (expected { name, version, register })`);
  }
  return { module, exported };
}

function assertPluginIdentity({ entry, exported, pluginNames }) {
  if (typeof exported.name !== "string" || !PLUGIN_NAME_RE.test(exported.name)) throw new Error(`plugin ${entry.spec}: invalid plugin name ${JSON.stringify(exported.name)}`);
  if (pluginNames.has(exported.name)) throw new Error(`plugin ${entry.spec}: duplicate plugin name ${JSON.stringify(exported.name)}`);
  if (exported.version !== entry.pin) throw new Error(`plugin ${entry.spec}: exported version ${JSON.stringify(exported.version)} does not match manifest pin ${entry.pin}`);
  if (typeof exported.register !== "function") throw new Error(`plugin ${entry.spec}: invalid plugin export (register must be a function)`);
  pluginNames.add(exported.name);
}

function pluginInfoFor({ exported, entry, pkg }) {
  return { name: exported.name, version: exported.version, declaredVersion: entry.pin, installedVersion: pkg.version, packageName: pkg.name };
}

function registerPlugin({ exported, entry, api }) {
  let registered;
  try {
    registered = exported.register(api);
  } catch (err) {
    const message = String(err?.message ?? "");
    if (message.startsWith(`${exported.name}:`) || message.startsWith("plugin ")) throw err;
    throw new Error(`plugin ${entry.spec}: register failed: ${err?.message ?? err}`);
  }
  if (registered && typeof registered.then === "function") throw new Error(`plugin ${entry.spec}: register must be synchronous`);
}

function pluginPlanEntry({ entry, prepared, pluginInfo, migrations, commands, serverTasks }) {
  const { pkg, packageDir, meta, entryFile, module, exported } = prepared;
  return {
    name: exported.name, version: exported.version, declaredVersion: entry.pin,
    installedVersion: pkg.version, packageName: pkg.name, spec: entry.spec,
    absolute: entry.absolute, packageDir, packageJson: pkg,
    packageJsonPath: meta.packageJsonPath, entryFile, module, pluginInfo,
    migrations, commands, serverTasks,
  };
}

async function preparePluginEntry({ entry, manifest, coreVersion, fsImpl }) {
  const meta = readEntryPackage({ entry, manifest, coreVersion, fsImpl });
  const { module, exported } = await importPluginEntry({ entry, entryFile: meta.entryFile });
  return { meta, pkg: meta.pkg, packageDir: meta.packageDir, entryFile: meta.entryFile, module, exported };
}

function registerPluginEntry({ entry, prepared, plan, allCommands, allTasks, coreVersion }) {
  const { exported, pkg } = prepared;
  const pluginMigrations = [];
  const pluginCommands = new Map();
  const pluginTasks = new Map();
  const pluginInfo = pluginInfoFor({ exported, entry, pkg });
  const api = makeRegistrationApi({
    pluginName: exported.name, coreVersion, pluginInfo, pluginMigrations,
    pluginCommands, pluginTasks, extensions: plan.extensions, allCommands, allTasks,
  });
  registerPlugin({ exported, entry, api });
  const migrations = [...pluginMigrations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return pluginPlanEntry({ entry, prepared, pluginInfo, migrations, commands: pluginCommands, serverTasks: pluginTasks });
}

export async function loadPlugins({
  home = currentHome(),
  manifestPath = defaultManifestPath(home),
  coreVersion = VERSION,
  fsImpl = fs,
  logger,
} = {}) {
  const manifest = readManifestFile({ home, manifestPath, fsImpl });
  const plan = initialPlan({ manifest, coreVersion });
  if (!manifest.exists) return plan;
  const allCommands = new Map();
  const allTasks = new Map();
  const pluginNames = new Set();
  for (const entry of manifest.entries) {
    const prepared = await preparePluginEntry({ entry, manifest, coreVersion, fsImpl });
    assertPluginIdentity({ entry, exported: prepared.exported, pluginNames });
    const plugin = registerPluginEntry({ entry, prepared, plan, allCommands, allTasks, coreVersion });
    plan.plugins.push(plugin);
    logger?.info?.(`winch: loaded plugin ${plugin.name}@${plugin.version}`);
  }
  plan.commands = new Map([...allCommands.entries()].map(([namespace, info]) => [namespace, info.handler]));
  plan.serverTasks = new Map([...allTasks.entries()].map(([name, info]) => [name, info.start]));
  return plan;
}
