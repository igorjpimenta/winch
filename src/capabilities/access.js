// access.js — evaluates one request's profile scope against the tool surface.
//
// A token's grant is one compiled profile; there is no union of roles and no
// fallback widening. When no profiles file is loaded the caller holds full
// access (OWNERSHIP included), and once profiles load every call must pass the
// single-profile policy gate.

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

export const FULL_ACCESS = Object.freeze({
  kind: "full",
  full: true,
  profileName: null,
  profileNotFound: false,
  bypassOwnership: true,
  tools: null,
});

export function fullAccess() {
  return FULL_ACCESS;
}

export function resolveAccess(snapshot, profileName) {
  if (!snapshot) return FULL_ACCESS;
  const profile = snapshot.profiles?.get?.(profileName) ??
    (snapshot instanceof Map ? snapshot.get(profileName) : null);
  if (!profile) {
    return {
      kind: "empty",
      full: false,
      profileName,
      profileNotFound: true,
      bypassOwnership: false,
      tools: new Map(),
    };
  }
  return {
    kind: "profile",
    full: false,
    profileName,
    profileNotFound: false,
    bypassOwnership: Boolean(profile.bypassOwnership),
    tools: profile.tools,
  };
}

export const accessForProfile = resolveAccess;

export function accessAllowsTool(access, toolName) {
  if (!access || access.full) return true;
  if (access.profileNotFound) return false;
  return Boolean(access.tools?.has(toolName));
}

export function visibleTools(access, defs = TOOL_DEFS) {
  if (!access || access.full) return defs;
  if (access.profileNotFound) return [];
  return defs.filter((def) => access.tools?.has(def.name));
}

export function canBypassOwnership(access) {
  if (!access) return true;
  return Boolean(access.full || access.bypassOwnership);
}

function denied(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra };
}

function present(args, key) {
  return Object.hasOwn(args, key) && args[key] !== undefined;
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

const VERB_DISPATCH = new Set([
  "backlog_capability_read",
  "backlog_capability_bind",
  "backlog_capability_prepare",
  "backlog_capability_admin",
]);

function capabilityFromArgs(toolName, args) {
  const raw = toolName === "backlog_capability_read"
    ? (args?.name ?? args?.capability)
    : (args?.capability ?? args?.name);
  return typeof raw === "string" ? raw.trim() : "";
}

export function checkCapabilityAccess(access, toolName, capability, verb, verbArgs) {
  if (!access || access.full) return { ok: true };
  if (access.profileNotFound) {
    return denied(
      "profile_not_found",
      `profile "${access.profileName ?? ""}" is not present in the current profiles file`,
    );
  }
  const grant = access.tools?.get(toolName);
  if (!grant) {
    return denied("tool_not_granted", `tool "${toolName}" is not granted to profile ${access.profileName}`);
  }
  if (grant.kind !== "verb") {
    return denied("tool_not_granted", `tool "${toolName}" is not granted as a capability tool`);
  }
  const capGrant = grant.capabilities?.get(capability);
  if (!capGrant) {
    return denied(
      "capability_not_granted",
      `capability "${capability}" is not granted for ${toolName}`,
      { capability },
    );
  }
  const verbName = typeof verb === "string" ? verb.trim() : "";
  if (!verbName) {
    if (toolName === "backlog_capability_read" && capGrant.defaultEnvelope) return { ok: true };
    return denied(
      "verb_not_granted",
      `${capability}: default read envelope is not granted`,
      { capability },
    );
  }
  const constraint = capGrant.verbs?.get(verbName);
  if (!constraint) {
    return denied(
      "verb_not_granted",
      `${capability}: verb "${verbName}" is not granted to profile ${access.profileName}`,
      { capability, verb: verbName },
    );
  }
  const verdict = checkConstraint(constraint, verbArgs);
  if (!verdict.ok) {
    return { ...verdict, capability, verb: verbName };
  }
  return { ok: true };
}

export function checkToolAccess(access, defOrName, args) {
  if (!access || access.full) return { ok: true };
  if (access.profileNotFound) {
    return denied(
      "profile_not_found",
      `profile "${access.profileName ?? ""}" is not present in the current profiles file`,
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
  if (grant.kind === "verb") {
    const capability = capabilityFromArgs(toolName, args);
    const verb = typeof args?.verb === "string" ? args.verb.trim() : "";
    return checkCapabilityAccess(access, toolName, capability, verb, args?.args);
  }
  return { ok: true };
}

export function assertToolDefRegistered(name) {
  return DEFS_BY_NAME.has(name);
}

export { VERB_DISPATCH };
