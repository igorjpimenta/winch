// access.js — evaluates one request's profile scope against the tool surface.
//
// A token's grant is one compiled profile; there is no union of roles and no
// fallback widening. A null snapshot resolves to a deny scope: callers without
// a loaded permissions file fail closed. A null access argument remains the
// trusted local-transport path (stdio has no permissions layer yet).

import { isDeepStrictEqual } from "node:util";
import { TOOL_DEFS } from "../tools/definitions.js";

const DEFS_BY_NAME = new Map(TOOL_DEFS.map((def) => [def.name, def]));

const TRANSPORT_ARGS = new Set([
  "winch_agent",
  "winch_session",
  "winch_consumer",
  "winch_instance",
  "_meta",
]);

const UNAVAILABLE_ACCESS = Object.freeze({
  kind: "empty",
  profileName: null,
  profileNotFound: false,
  unavailable: true,
  bypassOwnership: false,
  tools: new Map(),
  ask: new Map(),
});

export function unavailableAccess() {
  return UNAVAILABLE_ACCESS;
}

export function resolveAccess(snapshot, profileName) {
  if (!snapshot) return UNAVAILABLE_ACCESS;
  const profile = snapshot.profiles?.get?.(profileName) ??
    (snapshot instanceof Map ? snapshot.get(profileName) : null);
  if (!profile) {
    return {
      kind: "empty",
      profileName,
      profileNotFound: true,
      unavailable: false,
      bypassOwnership: false,
      tools: new Map(),
      ask: new Map(),
    };
  }
  return {
    kind: "profile",
    profileName,
    profileNotFound: false,
    unavailable: false,
    bypassOwnership: Boolean(profile.bypassOwnership),
    tools: profile.tools,
    ask: profile.ask ?? new Map(),
  };
}

export const accessForProfile = resolveAccess;

export function accessAllowsTool(access, toolName) {
  if (!access || access.profileNotFound || access.unavailable) return false;
  return Boolean(access.tools?.has(toolName));
}

export function visibleTools(access, defs = TOOL_DEFS) {
  if (!access || access.profileNotFound || access.unavailable) return [];
  return defs.filter((def) => access.tools?.has(def.name));
}

export function canBypassOwnership(access) {
  if (!access) return false;
  return Boolean(access.bypassOwnership);
}

function denied(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra };
}

function present(args, key) {
  return Object.hasOwn(args, key) && args[key] !== undefined;
}

function valueAtPath(root, path) {
  let current = root;
  for (const key of path ?? []) {
    if (current === null || typeof current !== "object") return undefined;
    current = current[key];
  }
  return current;
}

export function checkConstraint(constraint, rawArgs) {
  if (!constraint) return { ok: true };
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  const deny = new Set(constraint.deny ?? []);
  for (const key of deny) {
    if (present(args, key)) {
      return denied(
        "arg_key_denied",
        `arg "${key}" is denied by the profile`,
        { arg: key },
      );
    }
  }
  if (constraint.allow != null) {
    const allow = new Set(constraint.allow);
    for (const key of Object.keys(args)) {
      if (TRANSPORT_ARGS.has(key) || !present(args, key)) continue;
      if (!allow.has(key)) {
        return denied(
          "arg_key_not_allowed",
          `arg "${key}" is not allowed by the profile`,
          { arg: key },
        );
      }
    }
  }
  const denyValues = constraint.denyValues ?? new Map();
  for (const [key, values] of denyValues) {
    if (!present(args, key)) continue;
    if (values.some((value) => isDeepStrictEqual(value, args[key]))) {
      return denied(
        "arg_value_denied",
        `arg "${key}" has a value denied by the profile`,
        { arg: key },
      );
    }
  }
  const allowValues = constraint.allowValues ?? new Map();
  for (const [key, values] of allowValues) {
    if (!present(args, key)) continue;
    if (!values.some((value) => isDeepStrictEqual(value, args[key]))) {
      return denied(
        "arg_value_not_allowed",
        `arg "${key}" has a value not allowed by the profile`,
        { arg: key },
      );
    }
  }
  return { ok: true };
}

function trimmedPathValue(root, path) {
  const raw = valueAtPath(root, path);
  return typeof raw === "string" ? raw.trim() : "";
}

function checkDispatchAccess(access, grant, args) {
  const toolName = grant.toolName;
  const selector = trimmedPathValue(args, grant.selectorPath);
  const action = trimmedPathValue(args, grant.actionPath);
  const entityGrant = grant.entities.get(selector);
  if (!entityGrant) {
    const extra = {};
    if (grant.detailKeys?.entity) extra[grant.detailKeys.entity] = selector;
    return denied(
      grant.entityReason,
      `${grant.entityLabel} "${selector}" is not granted for ${toolName}`,
      { extra },
    );
  }
  const actionKey = action || "";
  const constraint = entityGrant.get(actionKey);
  if (!constraint) {
    const extra = {};
    if (grant.detailKeys?.entity) extra[grant.detailKeys.entity] = selector;
    if (actionKey) {
      if (grant.detailKeys?.action) extra[grant.detailKeys.action] = action;
      return denied(
        grant.actionReason,
        `${selector}: ${grant.actionLabel} "${action}" is not granted to profile ${access.profileName}`,
        { extra },
      );
    }
    return denied(
      grant.actionReason,
      `${selector}: ${grant.defaultEnvelopeLabel ?? `default ${grant.actionLabel} envelope`} is not granted`,
      { extra },
    );
  }
  const constraintArgs = valueAtPath(args, grant.actionArgsPath ?? []);
  const verdict = checkConstraint(constraint, constraintArgs);
  if (!verdict.ok) {
    const extra = {};
    if (grant.detailKeys?.entity) extra[grant.detailKeys.entity] = selector;
    if (grant.detailKeys?.action) extra[grant.detailKeys.action] = action;
    return { ...verdict, extra };
  }
  return { ok: true };
}

export function authorizeToolCall(access, defOrName, args) {
  if (!access) return { ok: true };
  if (access.unavailable) {
    return denied(
      "permissions_unavailable",
      "permissions policy is unavailable for this request",
    );
  }
  if (access.profileNotFound) {
    return denied(
      "profile_not_found",
      `profile "${access.profileName ?? ""}" is not present in the current permissions file`,
    );
  }
  const toolName = typeof defOrName === "string" ? defOrName : defOrName?.name;
  const grant = access.tools?.get(toolName);
  if (!grant) {
    return denied("tool_not_granted", `tool "${toolName}" is not granted to profile ${access.profileName}`);
  }
  if (grant.kind === "direct") {
    return checkConstraint(grant.constraint, args);
  }
  if (grant.kind === "dispatch") {
    return checkDispatchAccess(access, grant, args);
  }
  return { ok: true };
}

export function assertToolDefRegistered(name) {
  return DEFS_BY_NAME.has(name);
}


export function shouldAskToolCall(access, defOrName, args) {
  if (!access || access.unavailable || access.profileNotFound) return false;
  const toolName = typeof defOrName === "string" ? defOrName : defOrName?.name;
  const ask = access.ask?.get?.(toolName);
  if (!ask) return false;
  if (ask.kind === "direct") return true;
  if (ask.kind === "dispatch") {
    const selector = trimmedPathValue(args, ask.selectorPath);
    const action = trimmedPathValue(args, ask.actionPath);
    const entityAsk = ask.entities?.get(selector);
    if (!entityAsk) return false;
    return entityAsk.get(action || "") === true;
  }
  return false;
}
