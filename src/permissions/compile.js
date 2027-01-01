import {
  defaultPermissionsPath,
  isPlainObject,
  deepClone,
  deepMerge,
} from "./common.js";
import { parseYaml, frameError } from "./yaml.js";
import { compileProfileAsk, compileProfileTools } from "./tools.js";

function validateRootShape(value, doc, lineCounter) {
  if (!isPlainObject(value)) throw frameError(doc, lineCounter, [], "root must be a map with a profiles key");
  for (const key of Object.keys(value)) {
    if (key !== "profiles") throw frameError(doc, lineCounter, [key], `unknown root key "${key}" (only "profiles" is allowed)`);
  }
  if (!Object.hasOwn(value, "profiles")) {
    throw frameError(doc, lineCounter, ["profiles"], "missing profiles map");
  }
  if (!isPlainObject(value.profiles)) {
    throw frameError(doc, lineCounter, ["profiles"], "profiles must be a map of profile name to profile");
  }
  const names = Object.keys(value.profiles);
  if (names.length === 0) {
    throw frameError(doc, lineCounter, ["profiles"], "profiles map must not be empty");
  }
  for (const name of names) {
    if (!name) throw frameError(doc, lineCounter, ["profiles", name], "profile name must be non-empty");
    const profile = value.profiles[name];
    const pPath = ["profiles", name];
    if (!isPlainObject(profile)) {
      throw frameError(doc, lineCounter, pPath, "profile must be a map");
    }
    for (const key of Object.keys(profile)) {
      if (!["extends", "bypassOwnership", "tools", "ask"].includes(key)) {
        throw frameError(
          doc,
          lineCounter,
          [...pPath, key],
          `unknown profile key "${key}" (allowed: extends, bypassOwnership, tools, ask)`,
        );
      }
    }
    if (profile.extends !== undefined) {
      if (typeof profile.extends !== "string" || !profile.extends.trim()) {
        throw frameError(doc, lineCounter, [...pPath, "extends"], "extends must be a non-empty profile name");
      }
      if (profile.extends === name) {
        throw frameError(doc, lineCounter, [...pPath, "extends"], `profile "${name}" cannot extend itself`);
      }
    }
    if (profile.bypassOwnership !== undefined && typeof profile.bypassOwnership !== "boolean") {
      throw frameError(doc, lineCounter, [...pPath, "bypassOwnership"], "bypassOwnership must be a boolean");
    }
    if (profile.tools !== undefined && !isPlainObject(profile.tools)) {
      throw frameError(doc, lineCounter, [...pPath, "tools"], "tools must be a map of tool name to body");
    }
    if (profile.ask !== undefined && !isPlainObject(profile.ask)) {
      throw frameError(doc, lineCounter, [...pPath, "ask"], "ask must be a map of tool name to ask entry");
    }
    if (profile.extends === undefined && profile.tools === undefined) {
      throw frameError(doc, lineCounter, [...pPath, "tools"], "tools is required when extends is absent");
    }
  }
}

function resolveProfiles(rawProfiles, doc, lineCounter) {
  const memo = new Map();
  const resolving = new Set();
  function resolve(name, stack) {
    if (memo.has(name)) return memo.get(name);
    if (resolving.has(name)) {
      const cycle = [...stack, name].join(" -> ");
      throw frameError(
        doc,
        lineCounter,
        ["profiles", name, "extends"],
        `extends cycle: ${cycle}`,
      );
    }
    const raw = rawProfiles[name];
    resolving.add(name);
    let base = null;
    if (raw.extends !== undefined) {
      if (!Object.hasOwn(rawProfiles, raw.extends)) {
        throw frameError(
          doc,
          lineCounter,
          ["profiles", name, "extends"],
          `extends unknown profile "${raw.extends}"`,
        );
      }
      base = resolve(raw.extends, [...stack, name]);
    }
    resolving.delete(name);
    const bypassOwnership =
      raw.bypassOwnership !== undefined
        ? raw.bypassOwnership
        : (base?.bypassOwnership ?? false);
    let tools;
    let ask;
    if (raw.extends !== undefined) {
      const baseTools = base?.tools ?? {};
      const childTools = raw.tools ?? {};
      tools = deepMerge(baseTools, childTools);
      const baseAsk = base?.ask ?? {};
      const childAsk = raw.ask ?? {};
      ask = deepMerge(baseAsk, childAsk);
    } else {
      tools = deepClone(raw.tools ?? {});
      ask = deepClone(raw.ask ?? {});
    }
    const effective = { bypassOwnership, tools, ask };
    memo.set(name, effective);
    return effective;
  }
  const out = new Map();
  for (const name of Object.keys(rawProfiles)) out.set(name, resolve(name, []));
  return out;
}

/**
 * Compile YAML text into a profile snapshot. Pure: no file writes.
 * Throws PermissionsError with keyPath/line/column on invalid input.
 */
export function compilePermissionsText(text, { filePath = defaultPermissionsPath(), surface } = {}) {
  if (!surface) throw new Error("winch: permissions compilation requires a tool grant surface");
  const { doc, lineCounter, value } = parseYaml(text, filePath);
  validateRootShape(value, doc, lineCounter);
  const effective = resolveProfiles(value.profiles, doc, lineCounter);
  const warnings = [];
  const profiles = new Map();
  for (const [name, profile] of effective) {
    const tools = compileProfileTools(name, profile.tools, doc, lineCounter, warnings, surface);
    const ask = compileProfileAsk(name, profile.ask, tools, doc, lineCounter, warnings, surface);
    profiles.set(name, {
      name,
      bypassOwnership: Boolean(profile.bypassOwnership),
      tools,
      ask,
      toolCount: tools.size,
      askCount: ask.size,
    });
  }
  const names = [...profiles.keys()].sort();
  const toolCount = [...profiles.values()].reduce((sum, p) => sum + p.toolCount, 0);
  const askCount = [...profiles.values()].reduce((sum, p) => sum + p.askCount, 0);
  return {
    snapshot: {
      filePath,
      profiles,
      profileNames: names,
      toolCount,
      askCount,
    },
    warnings,
  };
}

export const parsePermissions = compilePermissionsText;
export const compilePermissions = compilePermissionsText;
