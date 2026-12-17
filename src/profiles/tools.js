import { CAPABILITIES } from "../capabilities/index.js";
import { CAPABILITY_TOOL_META, TOOL_DEFS } from "../tools/definitions.js";
import { isPlainObject } from "./common.js";
import { frameError } from "./yaml.js";
import { parseConstraint } from "./constraints.js";

const VERB_DISPATCH_TOOLS = new Set(Object.keys(CAPABILITY_TOOL_META));
const TOOL_BY_NAME = new Map(TOOL_DEFS.map((def) => [def.name, def]));

function toolClass(toolName) {
  return CAPABILITY_TOOL_META[toolName]?.class;
}

function isDefaultEnvelopeTool(toolName) {
  return toolClass(toolName) === "read";
}

function globRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function specificity(pattern) {
  return pattern.replace(/\*/g, "").length;
}

function verbNames(capability, capabilities) {
  return Object.keys(capabilities[capability]?.meta?.verbs ?? {});
}

function admittedVerbs(capability, toolName, capabilities) {
  const verbs = capabilities[capability]?.meta?.verbs ?? {};
  const matchClass = toolClass(toolName);
  return Object.entries(verbs)
    .filter(([, meta]) => meta.class === matchClass)
    .map(([verb]) => verb)
    .sort();
}

function isAdmittedVerb(capability, verb, toolName, capabilities) {
  const meta = capabilities[capability]?.meta?.verbs?.[verb];
  if (!meta) return false;
  return meta.class === toolClass(toolName);
}

function compileVerbEntry(capability, body, toolName, segments, doc, lineCounter, warnings, capabilities) {
  if (!capabilities[capability]) {
    throw frameError(
      doc,
      lineCounter,
      segments,
      `unknown capability "${capability}" (known: ${Object.keys(capabilities).join(", ")})`,
    );
  }
  if (!isPlainObject(body)) {
    throw frameError(doc, lineCounter, segments, "capability body must be a map of verbs");
  }
  const keys = Object.keys(body);
  if (keys.length === 0) {
    if (isDefaultEnvelopeTool(toolName)) {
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
      const admitted = admittedVerbs(capability, toolName, capabilities);
      if (admitted.length === 0) {
        throw frameError(
          doc,
          lineCounter,
          [...segments, verbKey],
          `wildcard admits no ${toolName} verbs for ${capability}`,
        );
      }
      for (const verb of admitted) {
        const syntax = capabilities[capability].meta.verbs[verb].args ?? { type: "object", properties: {} };
        verbs.set(
          verb,
          parseConstraint(verbBody, [...segments, verbKey], syntax, doc, lineCounter, warnings),
        );
      }
      if (isDefaultEnvelopeTool(toolName)) defaultEnvelope = true;
      continue;
    }
    if (!capabilities[capability].meta.verbs?.[verbKey]) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, verbKey],
        `unknown verb "${verbKey}" for capability ${capability} (declared: ${verbNames(capability, capabilities).join(", ") || "(none)"})`,
      );
    }
    if (!isAdmittedVerb(capability, verbKey, toolName, capabilities)) {
      const actual = capabilities[capability].meta.verbs[verbKey].class;
      throw frameError(
        doc,
        lineCounter,
        [...segments, verbKey],
        `verb "${verbKey}" is class ${actual} and is not admitted by ${toolName}`,
      );
    }
    const syntax = capabilities[capability].meta.verbs[verbKey].args ?? { type: "object", properties: {} };
    verbs.set(
      verbKey,
      parseConstraint(verbBody, [...segments, verbKey], syntax, doc, lineCounter, warnings),
    );
    if (isDefaultEnvelopeTool(toolName) && verbKey === "read") defaultEnvelope = true;
  }
  return { defaultEnvelope, verbs };
}

function compileUnrestrictedConstraint() {
  return { allow: null, deny: [], allowValues: new Map(), denyValues: new Map() };
}

function compileVerbToolBody(body, toolName, segments, doc, lineCounter, warnings, capabilities, { wildcardAll = false } = {}) {
  if (!isPlainObject(body)) {
    throw frameError(doc, lineCounter, segments, "tool body must be a map");
  }
  const keys = Object.keys(body);
  if (keys.length === 0) {
    if (wildcardAll) {
      const caps = new Map();
      for (const capability of Object.keys(capabilities)) {
        const admitted = admittedVerbs(capability, toolName, capabilities);
        const verbs = new Map();
        for (const verb of admitted) verbs.set(verb, compileUnrestrictedConstraint());
        if (isDefaultEnvelopeTool(toolName) || admitted.length) {
          caps.set(capability, {
            defaultEnvelope: isDefaultEnvelopeTool(toolName),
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
      compileVerbEntry(capKey, entryBody, toolName, [...segments, capKey], doc, lineCounter, warnings, capabilities),
    );
  }
  if (wildcardCaps !== null) {
    const expanded = new Map();
    for (const capability of Object.keys(capabilities)) {
      try {
        const compiled = compileVerbEntry(
          capability,
          wildcardCaps,
          toolName,
          [...segments, "*"],
          doc,
          lineCounter,
          [],
          capabilities,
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

export function compileProfileTools(profileName, tools, doc, lineCounter, warnings, capabilities = CAPABILITIES) {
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
          capabilities,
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
