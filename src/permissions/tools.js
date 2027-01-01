import { isPlainObject } from "./common.js";
import { frameError } from "./yaml.js";
import { parseConstraint } from "./constraints.js";

function globRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function specificity(pattern) {
  return pattern.replace(/\*/g, "").length;
}

function compileUnrestrictedConstraint() {
  return { allow: null, deny: [], allowValues: new Map(), denyValues: new Map() };
}

function actionNames(actions) {
  return [...actions.keys()].sort();
}

function compileDispatchEntry(entity, body, descriptor, segments, doc, lineCounter, warnings) {
  const actions = descriptor.entities.get(entity);
  if (!actions) {
    throw frameError(
      doc,
      lineCounter,
      segments,
      `unknown ${descriptor.entityLabel} "${entity}" (known: ${[...descriptor.entities.keys()].join(", ")})`,
    );
  }
  if (!isPlainObject(body)) {
    throw frameError(
      doc,
      lineCounter,
      segments,
      `${descriptor.entityLabel} body must be a map of ${descriptor.actionLabel}s`,
    );
  }
  const hasDefaultEnvelope = descriptor.defaultEnvelopeAction !== null;
  const keys = Object.keys(body);
  const compiled = new Map();
  if (keys.length === 0) {
    if (hasDefaultEnvelope) {
      compiled.set("", compileUnrestrictedConstraint());
      return compiled;
    }
    throw frameError(
      doc,
      lineCounter,
      segments,
      `empty ${descriptor.entityLabel} entry grants no ${descriptor.actionLabel}s (use ${descriptor.actionLabel} names or '*')`,
    );
  }
  for (const actionKey of keys) {
    const actionBody = body[actionKey];
    if (actionKey === "*") {
      const admitted = actionNames(actions).filter((name) => actions.get(name).admitted);
      if (admitted.length === 0) {
        throw frameError(
          doc,
          lineCounter,
          [...segments, actionKey],
          `wildcard admits no ${descriptor.toolName} ${descriptor.actionLabel}s for ${entity}`,
        );
      }
      for (const actionName of admitted) {
        const meta = actions.get(actionName);
        compiled.set(
          actionName,
          parseConstraint(actionBody, [...segments, actionKey], meta.schema, doc, lineCounter, warnings),
        );
      }
      if (hasDefaultEnvelope) compiled.set("", compileUnrestrictedConstraint());
      continue;
    }
    const meta = actions.get(actionKey);
    if (!meta) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, actionKey],
        `unknown ${descriptor.actionLabel} "${actionKey}" for ${descriptor.entityLabel} ${entity} (declared: ${actionNames(actions).join(", ") || "(none)"})`,
      );
    }
    if (!meta.admitted) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, actionKey],
        `${descriptor.actionLabel} "${actionKey}" is class ${meta.class} and is not admitted by ${descriptor.toolName}`,
      );
    }
    compiled.set(
      actionKey,
      parseConstraint(actionBody, [...segments, actionKey], meta.schema, doc, lineCounter, warnings),
    );
    if (hasDefaultEnvelope && actionKey === descriptor.defaultEnvelopeAction) {
      compiled.set("", compileUnrestrictedConstraint());
    }
  }
  return compiled;
}

function unrestrictedEntityGrant(actions, hasDefaultEnvelope) {
  const compiled = new Map();
  for (const actionName of actionNames(actions)) {
    if (actions.get(actionName).admitted) compiled.set(actionName, compileUnrestrictedConstraint());
  }
  if (hasDefaultEnvelope) compiled.set("", compileUnrestrictedConstraint());
  return compiled;
}

function compileDispatchBody(body, descriptor, segments, doc, lineCounter, warnings, { wildcardAll = false } = {}) {
  if (!isPlainObject(body)) {
    throw frameError(doc, lineCounter, segments, "tool body must be a map");
  }
  const keys = Object.keys(body);
  const hasDefaultEnvelope = descriptor.defaultEnvelopeAction !== null;
  if (keys.length === 0) {
    if (wildcardAll) {
      const grants = new Map();
      for (const [entity, actions] of descriptor.entities) {
        const compiled = unrestrictedEntityGrant(actions, hasDefaultEnvelope);
        if (hasDefaultEnvelope || compiled.size > 0) grants.set(entity, compiled);
      }
      return grants;
    }
    // Exact dispatched tool body {} grants nothing, so the tool is hidden.
    return new Map();
  }
  const grants = new Map();
  let wildcardBody = null;
  for (const entityKey of keys) {
    const entryBody = body[entityKey];
    if (entityKey === "*") {
      wildcardBody = entryBody;
      continue;
    }
    grants.set(
      entityKey,
      compileDispatchEntry(entityKey, entryBody, descriptor, [...segments, entityKey], doc, lineCounter, warnings),
    );
  }
  if (wildcardBody !== null) {
    const expanded = new Map();
    for (const entity of descriptor.entities.keys()) {
      try {
        const compiled = compileDispatchEntry(
          entity,
          wildcardBody,
          descriptor,
          [...segments, "*"],
          doc,
          lineCounter,
          [],
        );
        if (compiled.size > 0) expanded.set(entity, compiled);
      } catch (err) {
        const detail = err?.detail ?? err?.message ?? String(err);
        warnings.push({
          path: [...segments, "*"].join("."),
          message: `${descriptor.entityLabel} wildcard skipped ${entity} for ${descriptor.toolName}: ${detail}`,
        });
      }
    }
    if (expanded.size === 0) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, "*"],
        `${descriptor.entityLabel} wildcard '*' matched no ${descriptor.entityLabel} valid for this tool`,
      );
    }
    for (const [entity, compiled] of expanded) {
      if (!grants.has(entity)) grants.set(entity, compiled);
    }
  }
  return grants;
}

function compileDirectBody(body, schema, segments, doc, lineCounter, warnings) {
  return parseConstraint(body, segments, schema, doc, lineCounter, warnings);
}

function requireSurface(surface) {
  if (!surface || typeof surface.dispatchFor !== "function" || !(surface.defsByName instanceof Map)) {
    throw new Error("winch: permissions compilation requires a tool grant surface");
  }
  return surface;
}

export function compileProfileTools(profileName, tools, doc, lineCounter, warnings, surface) {
  surface = requireSurface(surface);
  const profilePath = ["profiles", profileName, "tools"];
  const entries = [];
  for (const [pattern, body] of Object.entries(tools ?? {})) {
    const toolPath = [...profilePath, pattern];
    const exact = surface.defsByName.has(pattern);
    let matched;
    if (exact) {
      matched = [pattern];
    } else if (pattern.includes("*")) {
      const re = globRegex(pattern);
      matched = surface.toolNames.filter((name) => re.test(name));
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
    const matchedDefs = matched.map((name) => surface.defsByName.get(name));
    const hasDispatch = matchedDefs.some((def) => surface.isDispatch(def.name));
    const hasDirect = matchedDefs.some((def) => !surface.isDispatch(def.name));
    if (!exact && hasDispatch && hasDirect) {
      if (!isPlainObject(body) || Object.keys(body).length !== 0) {
        throw frameError(
          doc,
          lineCounter,
          toolPath,
          `wildcard "${pattern}" matches both direct and dispatched tools and must use {}`,
        );
      }
    }
    const isWildcard = !exact;
    for (const def of matchedDefs) {
      const descriptor = surface.dispatchFor(def.name);
      let grant;
      if (descriptor) {
        const entities = compileDispatchBody(
          body,
          descriptor,
          toolPath,
          doc,
          lineCounter,
          warnings,
          { wildcardAll: isWildcard && (!isPlainObject(body) || Object.keys(body).length === 0) },
        );
        if (entities.size === 0) continue;
        grant = {
          kind: "dispatch",
          toolName: def.name,
          selectorPath: descriptor.selectorPath,
          actionPath: descriptor.actionPath,
          actionArgsPath: descriptor.actionArgsPath,
          entityLabel: descriptor.entityLabel,
          actionLabel: descriptor.actionLabel,
          entityReason: descriptor.entityReason,
          actionReason: descriptor.actionReason,
          detailKeys: descriptor.detailKeys,
          defaultEnvelopeLabel: descriptor.defaultEnvelopeLabel,
          entities,
        };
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


function askWarning(warnings, segments, message) {
  warnings.push({
    path: segments.join("."),
    message: `${segments.join(".")}: ${message} — ask entry dropped`,
  });
}

function compileAskEntity(entity, body, descriptor, grantEntity, toolName, profileName, segments, warnings) {
  const actions = descriptor.entities.get(entity);
  if (!actions) {
    askWarning(warnings, segments, `unknown ${descriptor.entityLabel} "${entity}" (known: ${[...descriptor.entities.keys()].join(", ")}) for ${toolName}`);
    return null;
  }
  if (!grantEntity) {
    askWarning(warnings, segments, `${descriptor.entityLabel} "${entity}" is not granted to profile ${profileName} for ${toolName}`);
    return null;
  }
  if (!isPlainObject(body)) {
    askWarning(warnings, segments, `ask body for ${descriptor.entityLabel} "${entity}" must be a map of ${descriptor.actionLabel}s`);
    return null;
  }
  const hasDefaultEnvelope = descriptor.defaultEnvelopeAction !== null;
  const keys = Object.keys(body);
  const compiled = new Map();
  if (keys.length === 0) {
    if (hasDefaultEnvelope && grantEntity.has("")) {
      compiled.set("", true);
      return compiled;
    }
    askWarning(
      warnings,
      segments,
      `empty ${descriptor.entityLabel} ask entry selects no ${descriptor.actionLabel}s for ${toolName}`,
    );
    return null;
  }
  for (const actionKey of keys) {
    const actionBody = body[actionKey];
    if (actionKey === "*") {
      const admitted = actionNames(actions).filter(
        (name) => actions.get(name).admitted && grantEntity.has(name),
      );
      if (admitted.length === 0) {
        askWarning(
          warnings,
          [...segments, actionKey],
          `wildcard selects no granted ${descriptor.toolName} ${descriptor.actionLabel}s for ${entity}`,
        );
        continue;
      }
      for (const actionName of admitted) {
        if (actionBody === false) continue;
        if (actionBody !== true) {
          askWarning(
            warnings,
            [...segments, actionKey, actionName],
            `${descriptor.actionLabel} ask must be true or false for ${toolName}`,
          );
          continue;
        }
        compiled.set(actionName, true);
      }
      if (hasDefaultEnvelope && grantEntity.has("") && actionBody === true) compiled.set("", true);
      continue;
    }
    const meta = actions.get(actionKey);
    if (!meta) {
      askWarning(
        warnings,
        [...segments, actionKey],
        `unknown ${descriptor.actionLabel} "${actionKey}" for ${descriptor.entityLabel} ${entity} (declared: ${actionNames(actions).join(", ") || "(none)"})`,
      );
      continue;
    }
    if (!meta.admitted) {
      askWarning(
        warnings,
        [...segments, actionKey],
        `${descriptor.actionLabel} "${actionKey}" is class ${meta.class} and is not admitted by ${toolName}`,
      );
      continue;
    }
    if (!grantEntity.has(actionKey)) {
      askWarning(
        warnings,
        [...segments, actionKey],
        `${descriptor.actionLabel} "${actionKey}" is not granted to profile ${profileName} for ${descriptor.entityLabel} ${entity}`,
      );
      continue;
    }
    if (actionBody === false) continue;
    if (actionBody !== true) {
      askWarning(
        warnings,
        [...segments, actionKey],
        `${descriptor.actionLabel} ask must be true or false for ${toolName}`,
      );
      continue;
    }
    compiled.set(actionKey, true);
    if (hasDefaultEnvelope && actionKey === descriptor.defaultEnvelopeAction && grantEntity.has("")) {
      compiled.set("", true);
    }
  }
  return compiled.size > 0 ? compiled : null;
}

function compileAskDispatchBody(body, descriptor, grant, toolName, profileName, segments, warnings) {
  if (!isPlainObject(body)) {
    askWarning(warnings, segments, `dispatched tool ask must be a map of ${descriptor.entityLabel} to ${descriptor.actionLabel}s for ${toolName}`);
    return null;
  }
  const keys = Object.keys(body);
  if (keys.length === 0) {
    askWarning(warnings, segments, `empty ask map for ${toolName}`);
    return null;
  }
  const entities = new Map();
  for (const entityKey of keys) {
    const entryBody = body[entityKey];
    if (entityKey === "*") {
      if (!isPlainObject(entryBody)) {
        askWarning(warnings, [...segments, entityKey], `entity wildcard ask must be a map of ${descriptor.actionLabel}s for ${toolName}`);
        continue;
      }
      let matchedAny = false;
      for (const entity of descriptor.entities.keys()) {
        const grantEntity = grant.entities.get(entity);
        if (!grantEntity) continue;
        const compiled = compileAskEntity(entity, entryBody, descriptor, grantEntity, toolName, profileName, [...segments, "*", entity], []);
        if (compiled && compiled.size > 0) {
          entities.set(entity, compiled);
          matchedAny = true;
        }
      }
      if (!matchedAny) {
        askWarning(warnings, [...segments, entityKey], `${descriptor.entityLabel} wildcard '*' matched no granted ${descriptor.entityLabel} for ${toolName}`);
      }
      continue;
    }
    const compiled = compileAskEntity(
      entityKey,
      entryBody,
      descriptor,
      grant.entities.get(entityKey),
      toolName,
      profileName,
      [...segments, entityKey],
      warnings,
    );
    if (compiled && compiled.size > 0) entities.set(entityKey, compiled);
  }
  return entities.size > 0 ? entities : null;
}

/**
 * Compile a profile's separate ask map against its already-compiled grants.
 * Invalid, unknown or ungranted entries become warnings and are dropped; the
 * profile still compiles with the remaining asks.
 */
export function compileProfileAsk(profileName, ask, compiledTools, doc, lineCounter, warnings, surface) {
  surface = requireSurface(surface);
  const profilePath = ["profiles", profileName, "ask"];
  const entries = [];
  for (const [pattern, body] of Object.entries(ask ?? {})) {
    const toolPath = [...profilePath, pattern];
    const exact = surface.defsByName.has(pattern);
    let matched;
    if (exact) {
      matched = [pattern];
    } else if (pattern.includes("*")) {
      const re = globRegex(pattern);
      matched = surface.toolNames.filter((name) => re.test(name));
    } else {
      matched = [];
    }
    if (matched.length === 0) {
      askWarning(warnings, toolPath, `unknown tool (pattern matched nothing) "${pattern}"`);
      continue;
    }
    for (const toolName of matched) {
      const def = surface.defsByName.get(toolName);
      const grant = compiledTools?.get(toolName);
      if (!grant) {
        askWarning(warnings, toolPath, `tool "${toolName}" is not granted to profile ${profileName}`);
        continue;
      }
      const descriptor = surface.dispatchFor(def.name);
      let compiledAsk = null;
      if (descriptor) {
        if (body === false) {
          compiledAsk = null;
        } else if (!isPlainObject(body)) {
          askWarning(warnings, toolPath, `dispatched tool ask for ${toolName} must be a map of ${descriptor.entityLabel} to ${descriptor.actionLabel}s`);
          continue;
        } else {
          const entities = compileAskDispatchBody(body, descriptor, grant, toolName, profileName, toolPath, warnings);
          if (entities) {
            compiledAsk = {
              kind: "dispatch",
              toolName,
              selectorPath: descriptor.selectorPath,
              actionPath: descriptor.actionPath,
              entities,
            };
          }
        }
      } else if (body === true) {
        compiledAsk = { kind: "direct", toolName };
      } else if (body === false) {
        compiledAsk = null;
      } else {
        askWarning(warnings, toolPath, `direct tool ask for ${toolName} must be true or false`);
        continue;
      }
      entries.push({
        pattern,
        matchedName: toolName,
        specificity: specificity(pattern),
        exact,
        ask: compiledAsk,
      });
    }
  }

  const byName = new Map();
  for (const entry of entries) {
    const list = byName.get(entry.matchedName) ?? [];
    list.push(entry);
    byName.set(entry.matchedName, list);
  }
  const compiledAsk = new Map();
  for (const [toolName, list] of byName) {
    const exactWinners = list.filter((entry) => entry.exact);
    let winners = exactWinners;
    if (winners.length === 0) {
      const max = Math.max(...list.map((entry) => entry.specificity));
      winners = list.filter((entry) => entry.specificity === max);
    }
    if (winners.length > 1) {
      const patterns = [...new Set(winners.map((entry) => entry.pattern))].sort();
      askWarning(warnings, [...profilePath, patterns[0]], `ambiguous wildcard patterns for ${toolName}: ${patterns.join(", ")}`);
      continue;
    }
    if (winners[0].ask) compiledAsk.set(toolName, winners[0].ask);
  }
  return compiledAsk;
}
