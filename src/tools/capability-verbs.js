// capability-verbs.js — verb admission and execution shared by every
// capability tool: the declared-verb check, class gating, ownership and the
// args validation against the same meta.verbs schema describe hands out.

import { ok, err } from "./shared.js";

const CLASS_TOOL = {
  read: "backlog_capability_read",
  bind: "backlog_capability_bind",
  prepare: "backlog_capability_prepare",
  admin: "backlog_capability_admin",
};
const ITEM_VERBS = new Set(["bind", "check", "checkout", "provision", "read"]);

export function capabilityModule(store, name) {
  return store.capability.modules?.[name] ?? null;
}

export function verbsOf(store, name) {
  return capabilityModule(store, name)?.meta?.verbs ?? {};
}

function verbNames(store, name) {
  return Object.keys(verbsOf(store, name)).sort();
}

export function declaredVerbError(store, name, verb) {
  const names = verbNames(store, name);
  return `${name}: unknown verb "${verb}" — declared verbs: ${names.length ? names.join(", ") : "(none)"}`;
}

function typeOk(value, expected) {
  if (expected === "string") return typeof value === "string";
  if (expected === "integer") return Number.isInteger(value);
  if (expected === "number") return typeof value === "number" && Number.isFinite(value);
  if (expected === "boolean") return typeof value === "boolean";
  if (expected === "array") return Array.isArray(value);
  if (expected === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  return true;
}

function requiredArgError(schema, args, verb, name) {
  for (const req of schema?.required ?? []) {
    if (args[req] === undefined || args[req] === null || args[req] === "") {
      return `${name}: ${verb} requires ${schema.required.join(", ")}`;
    }
  }
  return null;
}

// Per-property type and enum checks; the refusal names the argument so a
// guessed key is corrected in place.
function propTypeError(name, verb, props, args) {
  for (const [key, prop] of Object.entries(props)) {
    if (args[key] === undefined || args[key] === null) continue;
    const expected = Array.isArray(prop.type) ? prop.type : [prop.type];
    if (prop.type && !expected.some((t) => typeOk(args[key], t))) {
      return `${name}: ${verb}.${key} must be ${expected.join(" or ")}`;
    }
    if (prop.enum && !prop.enum.includes(args[key])) {
      return `${name}: ${verb}.${key} must be one of ${prop.enum.join(", ")}`;
    }
  }
  return null;
}

export function validateVerbArgs(name, verb, schema, raw) {
  const args = raw === undefined || raw === null ? {} : raw;
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { error: `${name}: ${verb} args must be an object` };
  }
  const props = schema?.properties ?? {};
  const keys = Object.keys(props);
  if (schema?.additionalProperties === false) {
    const unknown = Object.keys(args).filter((k) => !Object.hasOwn(props, k));
    if (unknown.length) {
      const key = unknown[0];
      const takes = keys.length ? `it takes ${keys.join(", ")}` : "it takes no arguments";
      return { error: `${name}: ${verb} does not take "${key}" — ${takes}` };
    }
  }
  const required = requiredArgError(schema, args, verb, name);
  if (required) return { error: required };
  const prop = propTypeError(name, verb, props, args);
  if (prop) return { error: prop };
  return { args };
}

function ownershipRefusal(store, name, itemId, identity, { allowUnscoped = false } = {}) {
  if (allowUnscoped) return null;
  const item = store.item.get(itemId);
  if (!item) return err(`${name}: not found: ${itemId}`, "not_found", { capability: name, itemId });
  if (item.assignee_agent !== identity.agent) {
    return err(`${name}: ${itemId} is not assigned to you`, "not_owned", { capability: name, itemId });
  }
  return null;
}

function ownershipCheck(store, { name, itemId, identity, toolClass, toolName, verb }) {
  const allowUnscoped = toolClass === "admin";
  if (ITEM_VERBS.has(verb)) {
    if (!itemId) return err(`${toolName}: itemId is required for ${name} ${verb}`, "rejected", { capability: name, verb });
    return ownershipRefusal(store, name, itemId, identity, { allowUnscoped });
  }
  if (itemId) return ownershipRefusal(store, name, itemId, identity, { allowUnscoped });
  return null;
}

function verbAdmission(store, { name, verb, toolClass }) {
  const verbMeta = verbsOf(store, name)[verb];
  if (!verbMeta) {
    return { error: err(declaredVerbError(store, name, verb), "rejected", { capability: name, verb }) };
  }
  const actualClass = verbMeta.class;
  if (actualClass !== toolClass) {
    return {
      error: err(
        `${name}: ${verb} is a ${actualClass} verb — call ${CLASS_TOOL[actualClass] ?? "the matching capability tool"}`,
        "rejected",
        { capability: name, verb, class: actualClass },
      ),
    };
  }
  if (!store.capability.enabled(name)) {
    return { error: err(`${name}: capability is off`, "rejected", { capability: name }) };
  }
  return { verbMeta };
}

function resultDetails(identity, name, verb, itemId, data) {
  const details = { status: "ok", agentId: identity.agent, capability: name, verb };
  if (itemId) details.itemId = itemId;
  if (Array.isArray(data)) details.count = data.length;
  if (data && typeof data === "object") {
    if (typeof data.ok === "boolean") details.ok = data.ok;
    if (typeof data.state === "string") details.state = data.state;
  }
  return details;
}

export async function runVerb({ store, name, verb, itemId, args, toolClass, identity, toolName }) {
  const module = capabilityModule(store, name);
  const admitted = verbAdmission(store, { name, verb, toolClass });
  if (admitted.error) return admitted.error;
  const verbMeta = admitted.verbMeta;
  const refusal = ownershipCheck(store, { name, itemId, identity, toolClass, toolName, verb });
  if (refusal) return refusal;
  const checked = validateVerbArgs(name, verb, verbMeta.args, args);
  if (checked.error) return err(checked.error, "rejected", { capability: name, verb });

  const run = module.actions?.[verb];
  if (typeof run !== "function") {
    return err(`winch: no handler for ${name} ${verb}`, "error", { capability: name, verb });
  }
  try {
    const data = await run({ store, itemId, args: checked.args, toolClass, identity, toolName });
    return ok(JSON.stringify(data), resultDetails(identity, name, verb, itemId, data));
  } catch (e) {
    const message = String(e?.message ?? e);
    return err(message.startsWith(`${name}:`) ? message : `${name}: ${message}`, "rejected", { capability: name, verb });
  }
}
