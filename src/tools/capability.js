import { ok, err } from "./shared.js";
import { ownershipGate } from "./ownership.js";
import { CAPABILITY_TOOL_META } from "./definitions.js";

const CLASS_TOOL = Object.fromEntries(
  Object.entries(CAPABILITY_TOOL_META).map(([toolName, meta]) => [meta.class, toolName]),
);

const ITEM_VERBS = new Set(["bind", "check", "checkout", "provision", "read"]);

function capabilityModule(store, name) {
  return store.capability.modules?.[name] ?? null;
}

function verbsOf(store, name) {
  return capabilityModule(store, name)?.meta?.verbs ?? {};
}

function verbNames(store, name) {
  return Object.keys(verbsOf(store, name)).sort();
}

function declaredVerbError(store, name, verb) {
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

// Validate args against the same meta.verbs schema capability_describe hand
// out; the refusal names the argument so a guessed key is corrected in place.
function validateVerbArgs(name, verb, schema, raw) {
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
  for (const req of schema?.required ?? []) {
    if (args[req] === undefined || args[req] === null || args[req] === "") {
      return { error: `${name}: ${verb} requires ${schema.required.join(", ")}` };
    }
  }
  for (const [key, prop] of Object.entries(props)) {
    if (args[key] === undefined || args[key] === null) continue;
    const expected = Array.isArray(prop.type) ? prop.type : [prop.type];
    if (prop.type && !expected.some((t) => typeOk(args[key], t))) {
      return { error: `${name}: ${verb}.${key} must be ${expected.join(" or ")}` };
    }
    if (prop.enum && !prop.enum.includes(args[key])) {
      return { error: `${name}: ${verb}.${key} must be one of ${prop.enum.join(", ")}` };
    }
  }
  return { args };
}

function ownershipRefusal(store, name, itemId, identity, access) {
  const item = store.item.get(itemId);
  if (!item) return err(`${name}: not found: ${itemId}`, "not_found", { capability: name, itemId });
  if (!ownershipGate({ access, item, identity }).ok) {
    return err(`${name}: ${itemId} is not assigned to you`, "not_owned", { capability: name, itemId });
  }
  return null;
}

async function runVerb({ store, name, verb, itemId, args, toolClass, identity, access, toolName }) {
  const module = capabilityModule(store, name);
  const meta = module.meta;
  const verbMeta = verbsOf(store, name)[verb];
  if (!verbMeta) {
    return err(declaredVerbError(store, name, verb), "rejected", { capability: name, verb });
  }
  const actualClass = verbMeta.class;
  const admitted = actualClass === toolClass;
  if (!admitted) {
    return err(
      `${name}: ${verb} is a ${actualClass} verb — call ${CLASS_TOOL[actualClass] ?? "the matching capability tool"}`,
      "rejected",
      { capability: name, verb, class: actualClass },
    );
  }
  if (!store.capability.enabled(name)) {
    return err(`${name}: capability is off`, "rejected", { capability: name });
  }
  if (ITEM_VERBS.has(verb)) {
    if (!itemId) return err(`${toolName}: itemId is required for ${name} ${verb}`, "rejected", { capability: name, verb });
    const refusal = ownershipRefusal(store, name, itemId, identity, access);
    if (refusal) return refusal;
  } else if (itemId) {
    const refusal = ownershipRefusal(store, name, itemId, identity, access);
    if (refusal) return refusal;
  }
  const checked = validateVerbArgs(name, verb, verbMeta.args, args);
  if (checked.error) return err(checked.error, "rejected", { capability: name, verb });
  const a = checked.args;

  const run = module.actions?.[verb];
  if (typeof run !== "function") {
    return err(`winch: no handler for ${name} ${verb}`, "error", { capability: name, verb });
  }
  try {
    const data = await run({ store, itemId, args: a, toolClass, identity, toolName });
    const details = { status: "ok", agentId: identity.agent, capability: name, verb };
    if (itemId) details.itemId = itemId;
    if (Array.isArray(data)) details.count = data.length;
    if (data && typeof data === "object") {
      if (typeof data.ok === "boolean") details.ok = data.ok;
      if (typeof data.state === "string") details.state = data.state;
    }
    return ok(JSON.stringify(data), details);
  } catch (e) {
    const message = String(e?.message ?? e);
    return err(message.startsWith(`${name}:`) ? message : `${name}: ${message}`, "rejected", { capability: name, verb });
  }
}

function readName(args, toolName) {
  const key = CAPABILITY_TOOL_META[toolName]?.capabilityArg ?? "capability";
  const raw = args?.[key];
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) return { error: err(`${toolName}: ${key} is required`, "rejected") };
  return { name };
}

export function createCapabilityTools({ store, logger }) {
  function action(toolClass, toolName) {
    return async (args, identity, _cfg, access) => {
      try {
        const { name, error } = readName(args, toolName);
        if (error) return error;
        const verbRaw = args?.verb;
        const verb = typeof verbRaw === "string" ? verbRaw.trim() : "";
        if (!verb) return err(`${toolName}: verb is required`, "rejected", { capability: name });
        if (!capabilityModule(store, name)) {
          return err(`${name}: unknown capability`, "not_found", { capability: name });
        }
        const itemRaw = toolClass === "admin" ? null : args?.itemId;
        const itemId = typeof itemRaw === "string" ? itemRaw.trim() : "";
        return await runVerb({
          store,
          name,
          verb,
          itemId: itemId || null,
          args: args?.args,
          toolClass,
          identity,
          access,
          toolName,
        });
      } catch (e) {
        logger?.warn?.(`${toolName} failed: ${e?.message}`);
        return err(`${toolName} failed: ${e?.message ?? e}`, "error");
      }
    };
  }

  return {
    async backlog_capability_list(args, identity) {
      try {
        const rows = store.capability.list()
          .filter((row) => row.known)
          .map(({ name, enabled }) => {
            const meta = capabilityModule(store, name)?.meta ?? {};
            return {
              name,
              enabled,
              appliesTo: meta.kinds ?? [],
              verbs: Object.keys(meta.verbs ?? {}).length,
              summary: meta.summary ?? null,
              satisfiedBy: meta.satisfiedBy ?? null,
            };
          });
        return ok(JSON.stringify(rows), { status: "ok", agentId: identity.agent, count: rows.length });
      } catch (e) {
        logger?.warn?.(`backlog_capability_list failed: ${e?.message}`);
        return err(`backlog_capability_list failed: ${e?.message}`, "error");
      }
    },

    async backlog_capability_read(args, identity, _cfg, access) {
      const { name, error } = readName(args, "backlog_capability_read");
      if (error) return error;
      const verbRaw = args?.verb;
      if (typeof verbRaw === "string" && verbRaw.trim() !== "") {
        if (!capabilityModule(store, name)) {
          return err(`backlog_capability_read: unknown capability: ${name}`, "not_found", { capability: name });
        }
        const itemRaw = args?.itemId;
        const itemId = typeof itemRaw === "string" ? itemRaw.trim() : "";
        return runVerb({
          store,
          name,
          verb: verbRaw.trim(),
          itemId: itemId || null,
          args: args?.args,
          toolClass: "read",
          identity,
          access,
          toolName: "backlog_capability_read",
        });
      }
      if (!capabilityModule(store, name)) {
        return err(`backlog_capability_read: unknown capability: ${name}`, "not_found", { capability: name });
      }
      const itemId = args?.itemId ?? null;
      if (!itemId) return err("backlog_capability_read: itemId is required", "rejected");
      try {
        if (!store.itemKindOf(itemId)) return err(`backlog_capability_read: not found: ${itemId}`, "not_found", { itemId });
        const read = store.capability.read(name, itemId);
        if (!read) return err(`backlog_capability_read: unknown capability: ${name}`, "not_found", { capability: name });
        return ok(JSON.stringify(read), {
          status: "ok",
          agentId: identity.agent,
          capability: name,
          itemId,
        });
      } catch (e) {
        logger?.warn?.(`backlog_capability_read failed: ${e?.message}`);
        return err(`backlog_capability_read failed: ${e?.message}`, "error", { itemId });
      }
    },

    async backlog_capability_describe(args, identity) {
      try {
        const { name, error } = readName(args, "backlog_capability_describe");
        if (error) return error;
        if (!capabilityModule(store, name)) {
          return err(`backlog_capability_describe: unknown capability: ${name}`, "not_found", { capability: name });
        }
        const verbs = verbsOf(store, name);
        const verbRaw = args?.verb;
        if (typeof verbRaw === "string" && verbRaw.trim() !== "") {
          const verb = verbRaw.trim();
          const verbMeta = verbs[verb];
          if (!verbMeta) {
            return err(declaredVerbError(store, name, verb), "rejected", { capability: name, verb });
          }
          return ok(JSON.stringify({
            capability: name,
            verb,
            class: verbMeta.class,
            network: Boolean(verbMeta.network),
            args: verbMeta.args ?? { type: "object", additionalProperties: false, properties: {} },
          }), { status: "ok", agentId: identity.agent, capability: name, verb });
        }
        return ok(JSON.stringify({
          name,
          verbs: Object.entries(verbs)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([verb, meta]) => ({
              verb,
              class: meta.class,
              network: Boolean(meta.network),
              summary: meta.summary ?? null,
            })),
        }), { status: "ok", agentId: identity.agent, capability: name });
      } catch (e) {
        logger?.warn?.(`backlog_capability_describe failed: ${e?.message}`);
        return err(`backlog_capability_describe failed: ${e?.message}`, "error");
      }
    },

    backlog_capability_bind: action("bind", "backlog_capability_bind"),
    backlog_capability_prepare: action("prepare", "backlog_capability_prepare"),
    backlog_capability_admin: action("admin", "backlog_capability_admin"),
  };
}

export function createCapabilityGrantAdapter({ capabilities } = {}) {
  if (!capabilities || typeof capabilities !== "object") {
    throw new Error("winch: capability grant adapter requires the runtime capability registry");
  }
  const entityNames = Object.keys(capabilities);
  return {
    toolNames: Object.keys(CAPABILITY_TOOL_META),
    entityLabel: "capability",
    actionLabel: "verb",
    entityReason: "capability_not_granted",
    actionReason: "verb_not_granted",
    detailKeys: { entity: "capability", action: "verb" },
    defaultEnvelopeLabel: "default read envelope",
    toolSpec(toolName) {
      const meta = CAPABILITY_TOOL_META[toolName];
      if (!meta) return null;
      return {
        selectorPath: [meta.capabilityArg],
        actionPath: ["verb"],
        actionArgsPath: ["args"],
        class: meta.class,
        defaultEnvelopeAction: meta.class === "read" ? "read" : null,
      };
    },
    entities() {
      return entityNames.map((name) => {
        const verbs = capabilities[name]?.meta?.verbs ?? {};
        return {
          name,
          actions: Object.entries(verbs).map(([verb, meta]) => ({
            name: verb,
            schema: meta.args,
            class: meta.class ?? null,
          })),
        };
      });
    },
    admitsAction(spec, _entity, action) {
      return action.class === spec.class;
    },
  };
}
