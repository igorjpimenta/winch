// grants.js — which capability verbs a bearer may call.
//
// The credential is the per-request authority: a bearer maps to a profile
// (which verb classes it may reach), and an optional per-agent profile only
// narrows it. A missing bearer config is a startup refusal, never a default.

import { timingSafeEqual } from "node:crypto";

export const VERB_CLASSES = ["read", "bind", "prepare", "admin"];

export const CLASS_TOOL = {
  read: "backlog_capability_read",
  bind: "backlog_capability_bind",
  prepare: "backlog_capability_prepare",
  admin: "backlog_capability_admin",
};

export const CAPABILITY_TOOLS = {
  backlog_capability_list: "read",
  backlog_capability_read: "read",
  backlog_capability_describe: "read",
  backlog_capability_bind: "bind",
  backlog_capability_prepare: "prepare",
  backlog_capability_admin: "admin",
};

// Profiles are capability grants only; backlog tools keep the surface they
// have always had. The admin class also bypasses item ownership; no other
// class does.
export const PROFILES = Object.freeze({
  planner: Object.freeze({ read: "*" }),
  reviewer: Object.freeze({ read: "*" }),
  worker: Object.freeze({ read: "*", bind: "*", prepare: "*" }),
  operator: Object.freeze({ read: "*", bind: "*", prepare: "*", admin: "*" }),
});

export const FULL_GRANT = Object.freeze({
  profile: "operator",
  tenant: null,
  classes: PROFILES.operator,
});

function parseProfile(raw, what) {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || !Object.hasOwn(PROFILES, name)) {
    throw new Error(
      `winch: refused ${what} (unknown profile ${JSON.stringify(raw)}). ` +
        `Known profiles: ${Object.keys(PROFILES).join(", ")}.`,
    );
  }
  return name;
}

function parseAgentMap(raw, what) {
  if (raw == null) return new Map();
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`winch: refused ${what} (expected an object mapping agent id to profile).`);
  }
  const out = new Map();
  for (const [agent, profile] of Object.entries(raw)) {
    if (!agent.trim()) throw new Error(`winch: refused ${what} (empty agent id).`);
    out.set(agent.trim(), parseProfile(profile, `${what} for ${agent}`));
  }
  return out;
}

function parseJsonEnv(env, key) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  try {
    return JSON.parse(String(raw));
  } catch {
    throw new Error(`winch: refused ${key} (not valid JSON).`);
  }
}

function parseEntry(token, raw, what) {
  if (!token || !token.trim()) throw new Error(`winch: refused ${what} (empty bearer token).`);
  if (typeof raw === "string") {
    return { token, profile: parseProfile(raw, what), tenant: null, agents: new Map() };
  }
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`winch: refused ${what} (value must be a profile name or { profile, tenant?, agents? }).`);
  }
  const profile = parseProfile(raw.profile, what);
  let tenant = null;
  if (raw.tenant !== undefined && raw.tenant !== null) {
    if (typeof raw.tenant !== "string" || raw.tenant.trim() === "") {
      throw new Error(`winch: refused ${what} (tenant must be a non-empty string).`);
    }
    tenant = raw.tenant.trim();
  }
  return { token, profile, tenant, agents: parseAgentMap(raw.agents, `${what} agents`) };
}

/**
 * Parse bearer credentials from the environment. `WINCH_BEARERS` is a JSON
 * map of token -> profile name or { profile, tenant?, agents? }. The legacy
 * `WINCH_BEARER` is still accepted as one operator token. At least one token
 * is required; malformed input refuses startup rather than falling open.
 */
export function parseBearerConfig({ env = process.env } = {}) {
  const tokens = new Map();
  const raw = parseJsonEnv(env, "WINCH_BEARERS");
  if (raw !== undefined) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("winch: refused WINCH_BEARERS (expected a JSON object mapping token to profile).");
    }
    for (const [token, value] of Object.entries(raw)) {
      const entry = parseEntry(token, value, "WINCH_BEARERS entry");
      tokens.set(entry.token, entry);
    }
  }
  const legacy = env?.WINCH_BEARER;
  if (typeof legacy === "string" && legacy.trim() !== "" && !tokens.has(legacy)) {
    tokens.set(legacy, { token: legacy, profile: "operator", tenant: null, agents: new Map() });
  }
  if (tokens.size === 0) {
    throw new Error(
      "winch: serve --mcp http refuses without WINCH_BEARER (local, but with auth). " +
        "Set WINCH_BEARER or WINCH_BEARERS in the environment.",
    );
  }
  const agentProfiles = parseAgentMap(parseJsonEnv(env, "WINCH_AGENT_PROFILES"), "WINCH_AGENT_PROFILES");
  return { tokens, agentProfiles };
}

function tokenMatches(a, b) {
  const ab = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Constant-time lookup across the configured tokens; null means 401. */
export function lookupBearer(config, token) {
  if (typeof token !== "string" || token === "") return null;
  let found = null;
  for (const entry of config.tokens.values()) {
    if (tokenMatches(entry.token, token)) found = entry;
  }
  return found;
}

export function bearerFromHeader(header) {
  if (typeof header !== "string") return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export function grantFromEntry(entry) {
  return {
    profile: entry.profile,
    tenant: entry.tenant ?? null,
    classes: PROFILES[entry.profile],
  };
}

function allowsClass(grant, cls) {
  if (!grant) return true;
  const allowed = grant.classes?.[cls];
  if (allowed === "*") return true;
  return Array.isArray(allowed) && allowed.length > 0;
}

export function grantAllowsTool(grant, toolName) {
  if (!grant) return true;
  const cls = CAPABILITY_TOOLS[toolName];
  if (!cls) return true;
  return allowsClass(grant, cls);
}

export function grantAllowsVerb(grant, cls) {
  if (!grant) return true;
  return allowsClass(grant, cls);
}

export function classLabel(cls) {
  return VERB_CLASSES.includes(cls) ? cls : "unknown";
}

function intersect(base, narrow) {
  const classes = {};
  for (const cls of VERB_CLASSES) {
    if (!allowsClass(base, cls) || !allowsClass(narrow, cls)) continue;
    const bv = base.classes[cls];
    const nv = narrow.classes[cls];
    if (bv === "*" && nv === "*") classes[cls] = "*";
    else if (bv === "*") classes[cls] = [...nv];
    else if (nv === "*") classes[cls] = [...bv];
    else {
      const both = bv.filter((v) => nv.includes(v));
      if (both.length) classes[cls] = both;
    }
  }
  return { ...base, classes };
}

/**
 * Apply an agent-level profile as a narrowing of the bearer's grant. A throw-
 * away profile can shrink the classes; it can never add one the bearer lacks.
 */
export function effectiveGrant(grant, entry, agent, agentProfiles) {
  if (!grant || !entry || !agent) return grant;
  const narrowProfile = entry.agents?.get?.(agent) ?? agentProfiles?.get?.(agent) ?? null;
  if (!narrowProfile) return grant;
  const narrowGrant = { profile: narrowProfile, tenant: grant.tenant, classes: PROFILES[narrowProfile] };
  return intersect(grant, narrowGrant);
}
