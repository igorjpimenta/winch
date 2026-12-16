// profiles.js — user-shipped capability profiles at ~/.winch/profiles.yaml.
//
// The file is compiled into an immutable snapshot of concrete tool grants.
// Invalid YAML is renamed to a timestamped .rejected copy with an appended
// explanation; a validated .last-good copy is the only fallback, so a typo can
// never silently widen a caller's access.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  LineCounter,
  isMap,
  isSeq,
  parseDocument,
} from "yaml";
import { CAPABILITIES } from "./index.js";
import { TOOL_DEFS } from "../tools/definitions.js";

const VERB_DISPATCH_TOOLS = new Set([
  "backlog_capability_read",
  "backlog_capability_bind",
  "backlog_capability_prepare",
  "backlog_capability_admin",
]);

const TOOL_CLASS = {
  backlog_capability_read: "read",
  backlog_capability_bind: "bind",
  backlog_capability_prepare: "prepare",
  backlog_capability_admin: "admin",
};

const TOOL_BY_NAME = new Map(TOOL_DEFS.map((def) => [def.name, def]));
const CONSTRAINT_KEYS = new Set(["allow", "deny", "allowValues", "denyValues"]);

export function defaultProfilesPath(home = os.homedir()) {
  return path.join(home, ".winch", "profiles.yaml");
}

export const resolveProfilesPath = defaultProfilesPath;

export function lastGoodPath(filePath = defaultProfilesPath()) {
  return `${filePath}.last-good`;
}

export class ProfileError extends Error {
  constructor(detail, { keyPath = null, line = 1, column = 1 } = {}) {
    const message = keyPath ? `${keyPath}: ${detail}` : detail;
    super(message);
    this.name = "ProfileError";
    this.detail = detail;
    this.keyPath = keyPath;
    this.line = line;
    this.column = column;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isJsonValue(v) {
  if (v === null) return true;
  if (typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(isJsonValue);
  if (isPlainObject(v)) return Object.values(v).every(isJsonValue);
  return false;
}

function deepClone(v) {
  if (Array.isArray(v)) return v.map(deepClone);
  if (isPlainObject(v)) {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = deepClone(val);
    return out;
  }
  return v;
}

function deepMerge(base, child) {
  if (!isPlainObject(base) || !isPlainObject(child)) return deepClone(child);
  const out = {};
  for (const [k, v] of Object.entries(base)) out[k] = deepClone(v);
  for (const [k, v] of Object.entries(child)) {
    if (Object.hasOwn(out, k) && isPlainObject(out[k]) && isPlainObject(v)) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = deepClone(v);
    }
  }
  return out;
}

function keyNodeAt(doc, segments) {
  let node = doc.contents;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (isMap(node)) {
      const pair = node.items.find((item) => {
        const key = item.key;
        return key && typeof key.value !== "undefined" && String(key.value) === String(seg);
      });
      if (!pair) return null;
      if (i === segments.length - 1) return pair.key ?? pair.value;
      node = pair.value;
    } else if (isSeq(node)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= node.items.length) return null;
      if (i === segments.length - 1) return node.items[idx];
      node = node.items[idx];
    } else {
      return null;
    }
  }
  return node;
}

function locate(doc, lineCounter, segments) {
  for (let len = segments.length; len >= 0; len--) {
    const node = keyNodeAt(doc, segments.slice(0, len));
    if (node?.range) {
      const pos = lineCounter.linePos(node.range[0]);
      return { line: pos.line, column: pos.col };
    }
  }
  return { line: 1, column: 1 };
}

function aggregateErrors(doc) {
  const errors = [...(doc.errors ?? [])];
  const warnings = [...(doc.warnings ?? [])];
  if (errors.length) return errors[0];
  if (warnings.length) return warnings[0];
  return null;
}

function parserLineColumn(err) {
  const pos = Array.isArray(err?.linePos) ? err.linePos[0] : null;
  return {
    line: pos?.line ?? 1,
    column: pos?.col ?? 1,
  };
}

function parseYaml(text, filePath) {
  const lineCounter = new LineCounter();
  let doc;
  try {
    doc = parseDocument(text, {
      lineCounter,
      prettyErrors: false,
      uniqueKeys: true,
      strict: true,
      merge: false,
      schema: "core",
    });
  } catch (err) {
    const { line, column } = parserLineColumn(err);
    throw new ProfileError(
      String(err?.message ?? err).split("\n")[0],
      { line, column },
    );
  }
  const problem = aggregateErrors(doc);
  if (problem) {
    const { line, column } = parserLineColumn(problem);
    const detail = String(problem.message ?? problem).split("\n")[0].replace(/:$/, "");
    throw new ProfileError(detail, { line, column, filePath });
  }
  // Custom YAML tags are not data here; the core schema is the whole dialect.
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.tag === "string" && node.tag.length > 0) {
      const pos = node.range ? lineCounter.linePos(node.range[0]) : { line: 1, col: 1 };
      throw new ProfileError(`YAML tag "${node.tag}" is not allowed`, {
        line: pos.line,
        column: pos.col,
        filePath,
      });
    }
    if (isMap(node)) for (const item of node.items) { visit(item.key); visit(item.value); }
    else if (isSeq(node)) for (const item of node.items) visit(item);
  };
  visit(doc.contents);
  let value;
  try {
    value = doc.toJS();
  } catch (err) {
    throw new ProfileError(String(err?.message ?? err).split("\n")[0], { filePath });
  }
  return { doc, lineCounter, value };
}

function globRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function specificity(pattern) {
  return pattern.replace(/\*/g, "").length;
}

function verbNames(capability) {
  return Object.keys(CAPABILITIES[capability]?.meta?.verbs ?? {});
}

function admittedVerbs(capability, toolName) {
  const verbs = CAPABILITIES[capability]?.meta?.verbs ?? {};
  const toolClass = TOOL_CLASS[toolName];
  return Object.entries(verbs)
    .filter(([verb, meta]) => {
      if (toolClass === "read") return meta.class === "read";
      if (toolClass === "admin") return meta.class === "admin" || verb === "bind";
      return meta.class === toolClass;
    })
    .map(([verb]) => verb)
    .sort();
}

function isAdmittedVerb(capability, verb, toolName) {
  const meta = CAPABILITIES[capability]?.meta?.verbs?.[verb];
  if (!meta) return false;
  const toolClass = TOOL_CLASS[toolName];
  if (toolClass === "read") return meta.class === "read";
  if (toolClass === "admin") return meta.class === "admin" || verb === "bind";
  return meta.class === toolClass;
}

function frameError(doc, lineCounter, segments, detail) {
  const { line, column } = locate(doc, lineCounter, segments);
  const keyPath = segments.length ? segments.join(".") : null;
  return new ProfileError(detail, { keyPath, line, column });
}

function parseConstraint(raw, segments, schema, doc, lineCounter, warnings) {
  if (!isPlainObject(raw)) throw frameError(doc, lineCounter, segments, "constraint must be a map");
  for (const key of Object.keys(raw)) {
    if (!CONSTRAINT_KEYS.has(key)) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, key],
        `unknown constraint key "${key}" (allowed: ${[...CONSTRAINT_KEYS].join(", ")})`,
      );
    }
  }
  const props = schema?.properties ?? {};
  const propNames = Object.keys(props).sort();
  const alternatives = propNames.length
    ? `schema properties: ${propNames.join(", ")}`
    : "schema takes no arguments";
  const checkArgKey = (key, pathSegments) => {
    if (!Object.hasOwn(props, key)) {
      throw frameError(
        doc,
        lineCounter,
        pathSegments,
        `unknown arg "${key}" — ${alternatives}`,
      );
    }
  };
  const parseKeyList = (name) => {
    if (!Object.hasOwn(raw, name)) return null;
    const list = raw[name];
    const listPath = [...segments, name];
    if (!Array.isArray(list)) {
      throw frameError(doc, lineCounter, listPath, `${name} must be a list of argument names`);
    }
    const out = [];
    for (const value of list) {
      if (typeof value !== "string" || value === "") {
        throw frameError(doc, lineCounter, listPath, `${name} entries must be non-empty strings`);
      }
      checkArgKey(value, [...listPath, value]);
      if (!out.includes(value)) out.push(value);
    }
    return out;
  };
  const parseValueMap = (name) => {
    if (!Object.hasOwn(raw, name)) return new Map();
    const map = raw[name];
    const mapPath = [...segments, name];
    if (!isPlainObject(map)) {
      throw frameError(doc, lineCounter, mapPath, `${name} must be a map of arg key to value list`);
    }
    const out = new Map();
    for (const [key, values] of Object.entries(map)) {
      checkArgKey(key, [...mapPath, key]);
      if (!Array.isArray(values)) {
        throw frameError(doc, lineCounter, [...mapPath, key], `${name}.${key} must be a list of JSON values`);
      }
      for (const value of values) {
        if (!isJsonValue(value)) {
          throw frameError(
            doc,
            lineCounter,
            [...mapPath, key],
            `${name}.${key} entries must be JSON-compatible values`,
          );
        }
      }
      out.set(key, deepClone(values));
    }
    return out;
  };

  const allow = parseKeyList("allow");
  const deny = parseKeyList("deny") ?? [];
  const allowValues = parseValueMap("allowValues");
  const denyValues = parseValueMap("denyValues");

  if (allow && allow !== null) {
    const required = schema?.required ?? [];
    const missing = required.filter((key) => !allow.includes(key));
    if (missing.length) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, "allow"],
        `allow must include required arg${missing.length > 1 ? "s" : ""} ${missing.join(", ")} — schema required: ${required.join(", ")}`,
      );
    }
  }

  const denySet = new Set(deny);
  let effectiveAllow = allow;
  if (effectiveAllow) {
    const kept = [];
    for (const key of effectiveAllow) {
      if (denySet.has(key)) {
        warnings.push({
          path: `${segments.join(".")}.allow.${key}`,
          message: `deny wins: ${segments.join(".")}.allow.${key} dropped (deny also forbids ${key})`,
        });
      } else {
        kept.push(key);
      }
    }
    effectiveAllow = kept;
  }
  const effectiveAllowValues = new Map();
  for (const [key, values] of allowValues) {
    if (denySet.has(key)) {
      warnings.push({
        path: `${segments.join(".")}.allowValues.${key}`,
        message: `deny wins: ${segments.join(".")}.allowValues.${key} dropped (deny forbids ${key})`,
      });
      continue;
    }
    if (denyValues.has(key)) {
      warnings.push({
        path: `${segments.join(".")}.allowValues.${key}`,
        message: `deny wins: ${segments.join(".")}.allowValues.${key} dropped (denyValues also constrains ${key})`,
      });
      continue;
    }
    effectiveAllowValues.set(key, values);
  }
  const effectiveDenyValues = new Map();
  for (const [key, values] of denyValues) {
    if (denySet.has(key)) {
      warnings.push({
        path: `${segments.join(".")}.denyValues.${key}`,
        message: `deny wins: ${segments.join(".")}.denyValues.${key} dropped (deny forbids ${key})`,
      });
      continue;
    }
    effectiveDenyValues.set(key, values);
  }

  return {
    allow: effectiveAllow,
    deny: [...denySet],
    allowValues: effectiveAllowValues,
    denyValues: effectiveDenyValues,
  };
}

function compileVerbEntry(capability, body, toolName, segments, doc, lineCounter, warnings) {
  if (!CAPABILITIES[capability]) {
    throw frameError(
      doc,
      lineCounter,
      segments,
      `unknown capability "${capability}" (known: ${Object.keys(CAPABILITIES).join(", ")})`,
    );
  }
  if (!isPlainObject(body)) {
    throw frameError(doc, lineCounter, segments, "capability body must be a map of verbs");
  }
  const keys = Object.keys(body);
  if (keys.length === 0) {
    if (toolName === "backlog_capability_read") {
      return { defaultEnvelope: true, verbs: new Map() };
    }
    throw frameError(
      doc,
      lineCounter,
      segments,
      "empty capability entry grants no verbs (use verb names or '*')",
    );
  }
  const verbs = new Map();
  let defaultEnvelope = false;
  for (const verbKey of keys) {
    const verbBody = body[verbKey];
    if (verbKey === "*") {
      const admitted = admittedVerbs(capability, toolName);
      if (admitted.length === 0) {
        throw frameError(
          doc,
          lineCounter,
          [...segments, verbKey],
          `wildcard admits no ${toolName} verbs for ${capability}`,
        );
      }
      for (const verb of admitted) {
        const syntax = CAPABILITIES[capability].meta.verbs[verb].args ?? { type: "object", properties: {} };
        verbs.set(
          verb,
          parseConstraint(verbBody, [...segments, verbKey], syntax, doc, lineCounter, warnings),
        );
      }
      if (toolName === "backlog_capability_read") defaultEnvelope = true;
      continue;
    }
    if (!CAPABILITIES[capability].meta.verbs?.[verbKey]) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, verbKey],
        `unknown verb "${verbKey}" for capability ${capability} (declared: ${verbNames(capability).join(", ") || "(none)"})`,
      );
    }
    if (!isAdmittedVerb(capability, verbKey, toolName)) {
      const actual = CAPABILITIES[capability].meta.verbs[verbKey].class;
      throw frameError(
        doc,
        lineCounter,
        [...segments, verbKey],
        `verb "${verbKey}" is class ${actual} and is not admitted by ${toolName}`,
      );
    }
    const syntax = CAPABILITIES[capability].meta.verbs[verbKey].args ?? { type: "object", properties: {} };
    verbs.set(
      verbKey,
      parseConstraint(verbBody, [...segments, verbKey], syntax, doc, lineCounter, warnings),
    );
    if (toolName === "backlog_capability_read" && verbKey === "read") defaultEnvelope = true;
  }
  return { defaultEnvelope, verbs };
}

function compileUnrestrictedConstraint() {
  return { allow: null, deny: [], allowValues: new Map(), denyValues: new Map() };
}

function compileVerbToolBody(body, toolName, segments, doc, lineCounter, warnings, { wildcardAll = false } = {}) {
  if (!isPlainObject(body)) {
    throw frameError(doc, lineCounter, segments, "tool body must be a map");
  }
  const keys = Object.keys(body);
  if (keys.length === 0) {
    if (wildcardAll) {
      const caps = new Map();
      for (const capability of Object.keys(CAPABILITIES)) {
        const admitted = admittedVerbs(capability, toolName);
        const verbs = new Map();
        for (const verb of admitted) verbs.set(verb, compileUnrestrictedConstraint());
        if (toolName === "backlog_capability_read" || admitted.length) {
          caps.set(capability, {
            defaultEnvelope: toolName === "backlog_capability_read",
            verbs,
          });
        }
      }
      return caps;
    }
    // Exact verb-dispatch tool body {} grants nothing, so the tool is hidden.
    return new Map();
  }
  const caps = new Map();
  let wildcardCaps = null;
  for (const capKey of Object.keys(body)) {
    const entryBody = body[capKey];
    if (capKey === "*") {
      wildcardCaps = entryBody;
      continue;
    }
    caps.set(
      capKey,
      compileVerbEntry(capKey, entryBody, toolName, [...segments, capKey], doc, lineCounter, warnings),
    );
  }
  if (wildcardCaps !== null) {
    const expanded = new Map();
    for (const capability of Object.keys(CAPABILITIES)) {
      try {
        const compiled = compileVerbEntry(
          capability,
          wildcardCaps,
          toolName,
          [...segments, "*"],
          doc,
          lineCounter,
          [],
        );
        if (compiled.verbs.size > 0 || compiled.defaultEnvelope) expanded.set(capability, compiled);
      } catch {
        // A capability whose verbs make this spec invalid is simply not matched.
      }
    }
    if (expanded.size === 0) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, "*"],
        "capability wildcard '*' matched no capability valid for this tool",
      );
    }
    for (const [capability, compiled] of expanded) {
      if (!caps.has(capability)) caps.set(capability, compiled);
    }
  }
  if (caps.size === 0) {
    // Only reachable for exact {} which is handled above; keep fail closed.
    return new Map();
  }
  return caps;
}

function compileDirectBody(body, schema, segments, doc, lineCounter, warnings) {
  return parseConstraint(body, segments, schema, doc, lineCounter, warnings);
}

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
      if (!["extends", "bypassOwnership", "tools"].includes(key)) {
        throw frameError(
          doc,
          lineCounter,
          [...pPath, key],
          `unknown profile key "${key}" (allowed: extends, bypassOwnership, tools)`,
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
    if (raw.extends !== undefined) {
      const baseTools = base?.tools ?? {};
      const childTools = raw.tools ?? {};
      tools = deepMerge(baseTools, childTools);
    } else {
      tools = deepClone(raw.tools ?? {});
    }
    const effective = { bypassOwnership, tools };
    memo.set(name, effective);
    return effective;
  }
  const out = new Map();
  for (const name of Object.keys(rawProfiles)) out.set(name, resolve(name, []));
  return out;
}

function compileProfileTools(profileName, tools, doc, lineCounter, warnings) {
  const profilePath = ["profiles", profileName, "tools"];
  const entries = [];
  for (const [pattern, body] of Object.entries(tools ?? {})) {
    const toolPath = [...profilePath, pattern];
    const exact = TOOL_BY_NAME.has(pattern);
    let matched;
    if (exact) {
      matched = [pattern];
    } else if (pattern.includes("*")) {
      const re = globRegex(pattern);
      matched = TOOL_DEFS.map((def) => def.name).filter((name) => re.test(name));
    } else {
      matched = [];
    }
    if (matched.length === 0) {
      throw frameError(
        doc,
        lineCounter,
        toolPath,
        "unknown tool (pattern matched nothing)",
      );
    }
    const matchedDefs = matched.map((name) => TOOL_BY_NAME.get(name));
    const hasVerb = matchedDefs.some((def) => VERB_DISPATCH_TOOLS.has(def.name));
    const hasDirect = matchedDefs.some((def) => !VERB_DISPATCH_TOOLS.has(def.name));
    if (!exact && hasVerb && hasDirect) {
      if (!isPlainObject(body) || Object.keys(body).length !== 0) {
        throw frameError(
          doc,
          lineCounter,
          toolPath,
          `wildcard "${pattern}" matches both direct and capability tools and must use {}`,
        );
      }
    }
    const isWildcard = !exact;
    for (const def of matchedDefs) {
      const isVerb = VERB_DISPATCH_TOOLS.has(def.name);
      let grant;
      if (isVerb) {
        const caps = compileVerbToolBody(
          body,
          def.name,
          toolPath,
          doc,
          lineCounter,
          warnings,
          { wildcardAll: isWildcard && (!isPlainObject(body) || Object.keys(body).length === 0) },
        );
        if (caps.size === 0) continue;
        grant = { kind: "verb", toolName: def.name, capabilities: caps };
      } else {
        grant = {
          kind: "direct",
          toolName: def.name,
          constraint: compileDirectBody(body, def.inputSchema, toolPath, doc, lineCounter, warnings),
        };
      }
      entries.push({ pattern, matchedName: def.name, specificity: specificity(pattern), exact, grant, toolPath });
    }
  }

  const byName = new Map();
  for (const entry of entries) {
    const list = byName.get(entry.matchedName) ?? [];
    list.push(entry);
    byName.set(entry.matchedName, list);
  }
  const compiledTools = new Map();
  for (const [toolName, list] of byName) {
    const exactWinners = list.filter((entry) => entry.exact);
    let winners = exactWinners;
    if (winners.length === 0) {
      const max = Math.max(...list.map((entry) => entry.specificity));
      winners = list.filter((entry) => entry.specificity === max);
    }
    if (winners.length > 1) {
      const patterns = [...new Set(winners.map((entry) => entry.pattern))].sort();
      throw frameError(
        doc,
        lineCounter,
        [...profilePath, patterns[0]],
        `ambiguous wildcard patterns for ${toolName}: ${patterns.join(", ")}`,
      );
    }
    compiledTools.set(toolName, winners[0].grant);
  }
  return compiledTools;
}

/**
 * Compile YAML text into a profile snapshot. Pure: no file writes.
 * Throws ProfileError with keyPath/line/column on invalid input.
 */
export function compileProfilesText(text, { filePath = defaultProfilesPath() } = {}) {
  const { doc, lineCounter, value } = parseYaml(text, filePath);
  validateRootShape(value, doc, lineCounter);
  const effective = resolveProfiles(value.profiles, doc, lineCounter);
  const warnings = [];
  const profiles = new Map();
  for (const [name, profile] of effective) {
    const tools = compileProfileTools(name, profile.tools, doc, lineCounter, warnings);
    profiles.set(name, {
      name,
      bypassOwnership: Boolean(profile.bypassOwnership),
      tools,
      toolCount: tools.size,
    });
  }
  const names = [...profiles.keys()].sort();
  const toolCount = [...profiles.values()].reduce((sum, p) => sum + p.toolCount, 0);
  return {
    snapshot: {
      filePath,
      profiles,
      profileNames: names,
      toolCount,
    },
    warnings,
  };
}

export const parseProfiles = compileProfilesText;
export const compileProfiles = compileProfilesText;

// ---- file lifecycle ------------------------------------------------------

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function isoSeconds(date) {
  return new Date(date).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function stamp(date) {
  return new Date(date).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function warningLines(warnings, existingText) {
  return warnings.filter((w) => !existingText.includes(`# ${w.message}`));
}

function appendWarningComment(text, warnings, date) {
  if (warnings.length === 0) return { text, changed: false };
  const header = `# --- winch warning at ${isoSeconds(date)} ---`;
  const lines = warnings.map((w) => `# ${w.message}`);
  const prefix = text.endsWith("\n") ? "" : "\n";
  return { text: `${text}${prefix}${header}\n${lines.join("\n")}\n`, changed: true };
}

function nextRejectedPath(filePath, date) {
  const base = `${filePath}.${stamp(date)}`;
  let candidate = `${base}.rejected`;
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = `${base}-${n}.rejected`;
    n += 1;
  }
  return candidate;
}

function rejectedComment(error, filePath, date) {
  const detail = String(error?.message ?? error).split("\n")[0];
  const line = error?.line ?? 1;
  const column = error?.column ?? 1;
  return [
    `# --- winch rejected this file at ${isoSeconds(date)} ---`,
    `# error: ${detail}`,
    `# at: line ${line}, column ${column}`,
    `# fix: correct the file and write a new ${filePath}; winch retries on change`,
    "",
  ].join("\n");
}

function rejectActiveFile(filePath, text, error, date, logger) {
  const rejected = nextRejectedPath(filePath, date);
  try {
    fs.renameSync(filePath, rejected);
    const prefix = text.endsWith("\n") ? "" : "\n";
    try {
      fs.appendFileSync(rejected, `${prefix}${rejectedComment(error, filePath, date)}`);
    } catch (err) {
      logger?.warn?.(`winch: failed to append rejection note to ${rejected}: ${err?.message ?? err}`);
    }
  } catch (err) {
    logger?.warn?.(`winch: failed to reject ${filePath}: ${err?.message ?? err}`);
    throw err;
  }
  return rejected;
}

function logSummary(logger, snapshot) {
  logger?.info?.(
    `winch: profiles loaded from ${snapshot.filePath} (${snapshot.profileNames.join(", ")}; ${snapshot.toolCount} tool grant${snapshot.toolCount === 1 ? "" : "s"})`,
  );
}

function acceptText({ text, filePath, logger, clock, writeActive = true, refreshLastGood = true }) {
  const { snapshot, warnings } = compileProfilesText(text, { filePath });
  const now = clock();
  const newWarnings = warningLines(warnings, text);
  let finalText = text;
  let activeWriteFailed = false;
  if (newWarnings.length > 0) {
    const appended = appendWarningComment(text, newWarnings, now);
    if (writeActive) {
      try {
        atomicWrite(filePath, appended.text);
        finalText = appended.text;
      } catch (err) {
        activeWriteFailed = true;
        logger?.warn?.(`winch: failed to append profile warning to ${filePath}: ${err?.message ?? err}`);
      }
    } else {
      finalText = appended.text;
    }
  }
  for (const warning of warnings) logger?.warn?.(`winch: ${warning.message}`);
  const lastGoodBytes = activeWriteFailed ? text : finalText;
  if (refreshLastGood) {
    try {
      atomicWrite(lastGoodPath(filePath), lastGoodBytes);
    } catch (err) {
      logger?.warn?.(`winch: failed to refresh ${lastGoodPath(filePath)}: ${err?.message ?? err}`);
    }
  }
  logSummary(logger, snapshot);
  return { snapshot, warnings, newWarnings, finalText: finalText, activeText: finalText };
}

function tryReadLastGood(filePath, logger, clock) {
  const lgPath = lastGoodPath(filePath);
  if (!fs.existsSync(lgPath)) return null;
  let bytes;
  try {
    bytes = fs.readFileSync(lgPath);
  } catch (err) {
    logger?.warn?.(`winch: cannot read ${lgPath}: ${err?.message ?? err}`);
    return null;
  }
  try {
    const accepted = acceptText({
      text: bytes.toString("utf8"),
      filePath: lgPath,
      logger: null,
      clock,
      writeActive: false,
      refreshLastGood: false,
    });
    return { bytes, snapshot: accepted.snapshot, acceptedText: accepted.finalText };
  } catch (err) {
    logger?.warn?.(`winch: ${lgPath} is not valid profiles YAML: ${err?.message ?? err}`);
    return null;
  }
}

function restoreLastGood(filePath, lastGoodBytes) {
  atomicWrite(filePath, lastGoodBytes);
}

/** CLI-facing loader: accepts the active file, falling back to last-good once. */
export function loadProfilesForCli({ filePath = defaultProfilesPath(), logger = null, clock = () => new Date() } = {}) {
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error(`winch: refused: profiles file not found at ${filePath}`);
    }
    throw err;
  }
  const text = bytes.toString("utf8");
  try {
    return acceptText({ text, filePath, logger, clock }).snapshot;
  } catch (err) {
    const rejected = rejectActiveFile(filePath, text, err, clock(), logger);
    logger?.warn?.(`winch: rejected ${filePath}: ${err.message} (saved as ${rejected})`);
    const lastGood = tryReadLastGood(filePath, logger, clock);
    if (!lastGood) {
      throw new Error(`winch: refused profiles file ${filePath}: ${err.message} (rejected copy: ${rejected})`);
    }
    restoreLastGood(filePath, lastGood.bytes);
    logger?.warn?.(`winch: restored ${lastGoodPath(filePath)} to ${filePath}`);
    return acceptText({
      text: lastGood.bytes.toString("utf8"),
      filePath,
      logger,
      clock,
    }).snapshot;
  }
}

export class ProfilesManager {
  constructor({ filePath = defaultProfilesPath(), logger = null, clock = () => new Date(), watchIntervalMs = 1000 } = {}) {
    this.filePath = filePath;
    this.logger = logger;
    this.clock = clock;
    this.watchIntervalMs = watchIntervalMs;
    this.current = null;
    this.lastSeenHash = null;
    this.watching = false;
    this.closed = false;
    this.debounceTimer = null;
    this.fileListener = null;
    this.reconcileTimer = null;
  }

  get loaded() {
    return this.current !== null;
  }

  get snapshot() {
    return this.current;
  }

  start() {
    let bytes = null;
    try {
      bytes = fs.readFileSync(this.filePath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (bytes === null) {
      this.current = null;
      this.lastSeenHash = null;
      this.logger?.warn?.(
        `winch: profiles file not found at ${this.filePath}; MCP HTTP runs unrestricted for WINCH_BEARER requests until a profiles file is created`,
      );
      this.startWatcher();
      return { mode: "absent", snapshot: null };
    }
    const text = bytes.toString("utf8");
    try {
      const accepted = acceptText({
        text,
        filePath: this.filePath,
        logger: this.logger,
        clock: this.clock,
      });
      this.current = accepted.snapshot;
      this.lastSeenHash = sha256(fs.readFileSync(this.filePath));
      this.startWatcher();
      return { mode: "loaded", snapshot: this.current };
    } catch (err) {
      const rejected = rejectActiveFile(this.filePath, text, err, this.clock(), this.logger);
      this.logger?.warn?.(`winch: rejected ${this.filePath}: ${err.message} (saved as ${rejected})`);
      const lastGood = tryReadLastGood(this.filePath, this.logger, this.clock);
      if (!lastGood) {
        throw new Error(`winch: refused profiles file ${this.filePath}: ${err.message} (rejected copy: ${rejected})`);
      }
      restoreLastGood(this.filePath, lastGood.bytes);
      this.logger?.warn?.(`winch: restored ${lastGoodPath(this.filePath)} to ${this.filePath}; serving profiles from last-good`);
      const accepted = acceptText({
        text: lastGood.bytes.toString("utf8"),
        filePath: this.filePath,
        logger: this.logger,
        clock: this.clock,
      });
      this.current = accepted.snapshot;
      this.lastSeenHash = sha256(fs.readFileSync(this.filePath));
      this.startWatcher();
      return { mode: "last-good", snapshot: this.current, rejected };
    }
  }

  startWatcher() {
    if (this.watching || this.closed) return;
    this.watching = true;
    this.fileListener = () => this.schedule();
    fs.watchFile(this.filePath, { interval: this.watchIntervalMs, persistent: true }, this.fileListener);
    // fs.watchFile takes its baseline stat asynchronously, so an edit landing
    // before that callback would never fire a change event. One delayed check
    // reconciles against lastSeenHash once the baseline exists.
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.check();
    }, this.watchIntervalMs);
  }

  schedule() {
    if (this.closed || !this.watching) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.check();
    }, 50);
  }

  check() {
    if (this.closed) return;
    let bytes;
    try {
      bytes = fs.readFileSync(this.filePath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        if (this.current) {
          this.logger?.warn?.(`winch: profiles file ${this.filePath} disappeared; keeping current snapshot`);
          const lastGood = tryReadLastGood(this.filePath, this.logger, this.clock);
          if (lastGood) {
            try {
              restoreLastGood(this.filePath, lastGood.bytes);
              this.lastSeenHash = sha256(lastGood.bytes);
            } catch (writeErr) {
              this.logger?.warn?.(`winch: failed to restore ${this.filePath}: ${writeErr?.message ?? writeErr}`);
            }
          }
        }
        return;
      }
      this.logger?.warn?.(`winch: profiles reload read failed: ${err?.message ?? err}`);
      return;
    }
    const hash = sha256(bytes);
    if (this.lastSeenHash !== null && hash === this.lastSeenHash) return;
    if (this.lastSeenHash === null && this.current === null) {
      // Was absent at startup: a new file is a valid reload target.
    }
    const text = bytes.toString("utf8");
    try {
      const accepted = acceptText({
        text,
        filePath: this.filePath,
        logger: this.logger,
        clock: this.clock,
      });
      this.current = accepted.snapshot;
      this.lastSeenHash = sha256(fs.readFileSync(this.filePath));
    } catch (err) {
      let rejected = null;
      try {
        rejected = rejectActiveFile(this.filePath, text, err, this.clock(), this.logger);
      } catch (rejectErr) {
        this.logger?.warn?.(`winch: failed to reject invalid ${this.filePath}: ${rejectErr?.message ?? rejectErr}`);
      }
      this.logger?.warn?.(
        `winch: rejected reload of ${this.filePath}: ${err.message}${rejected ? ` (saved as ${rejected})` : ""}; keeping current snapshot`,
      );
      const lastGood = tryReadLastGood(this.filePath, this.logger, this.clock);
      if (lastGood) {
        try {
          restoreLastGood(this.filePath, lastGood.bytes);
          this.lastSeenHash = sha256(lastGood.bytes);
        } catch (writeErr) {
          this.logger?.warn?.(`winch: failed to restore ${lastGoodPath(this.filePath)}: ${writeErr?.message ?? writeErr}`);
        }
      } else {
        this.lastSeenHash = null;
      }
    }
  }

  close() {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.watching) {
      fs.unwatchFile(this.filePath, this.fileListener);
      this.watching = false;
      this.fileListener = null;
    }
  }
}

export function createProfilesManager(options = {}) {
  return new ProfilesManager(options);
}
