import { err, ok } from "./shared.js";
import { capabilityModule, verbsOf, declaredVerbError, runVerb } from "./capability-verbs.js";

function readName(args, toolName) {
  const key = toolName === "backlog_capability_read" ? "name" : "capability";
  const raw = args?.[key];
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) return { error: err(`${toolName}: ${key} is required`, "rejected") };
  return { name };
}

function capabilityList({ store, logger, identity }) {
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
}

function verbCall({ store, name, verbRaw, itemId, args, identity, toolClass, toolName }) {
  return runVerb({
    store,
    name,
    verb: verbRaw.trim(),
    itemId: itemId || null,
    args: args?.args,
    toolClass,
    identity,
    toolName,
  });
}

function readViaVerb({ store, args, identity, name, verbRaw }) {
  if (!capabilityModule(store, name)) {
    return err(`backlog_capability_read: unknown capability: ${name}`, "not_found", { capability: name });
  }
  const itemRaw = args?.itemId;
  const itemId = typeof itemRaw === "string" ? itemRaw.trim() : "";
  return verbCall({ store, name, verbRaw, itemId, args, identity, toolClass: "read", toolName: "backlog_capability_read" });
}

function readPlain({ store, logger, identity, name, args }) {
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
}

function capabilityRead({ store, logger, args, identity }) {
  const { name, error } = readName(args, "backlog_capability_read");
  if (error) return error;
  const verbRaw = args?.verb;
  if (typeof verbRaw === "string" && verbRaw.trim() !== "") {
    return readViaVerb({ store, args, identity, name, verbRaw });
  }
  return readPlain({ store, logger, identity, name, args });
}

function describeVerb({ store, identity, name, verb }) {
  const verbMeta = verbsOf(store, name)[verb];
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

function describeAll({ store, identity, name }) {
  const verbs = verbsOf(store, name);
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
}

function capabilityDescribe({ store, logger, args, identity }) {
  try {
    const { name, error } = readName(args, "backlog_capability_describe");
    if (error) return error;
    if (!capabilityModule(store, name)) {
      return err(`backlog_capability_describe: unknown capability: ${name}`, "not_found", { capability: name });
    }
    const verbRaw = args?.verb;
    if (typeof verbRaw === "string" && verbRaw.trim() !== "") {
      return describeVerb({ store, identity, name, verb: verbRaw.trim() });
    }
    return describeAll({ store, identity, name });
  } catch (e) {
    logger?.warn?.(`backlog_capability_describe failed: ${e?.message}`);
    return err(`backlog_capability_describe failed: ${e?.message}`, "error");
  }
}

// Mutating verbs share one admission path; only the tool class changes.
function makeAction({ store, logger, toolClass, toolName }) {
  return async (args, identity) => {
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
        toolName,
      });
    } catch (e) {
      logger?.warn?.(`${toolName} failed: ${e?.message}`);
      return err(`${toolName} failed: ${e?.message ?? e}`, "error");
    }
  };
}

export function createCapabilityTools({ store, logger }) {
  return {
    backlog_capability_list: (args, identity) => capabilityList({ store, logger, args, identity }),
    backlog_capability_read: (args, identity) => capabilityRead({ store, logger, args, identity }),
    backlog_capability_describe: (args, identity) => capabilityDescribe({ store, logger, args, identity }),
    backlog_capability_bind: makeAction({ store, logger, toolClass: "bind", toolName: "backlog_capability_bind" }),
    backlog_capability_prepare: makeAction({ store, logger, toolClass: "prepare", toolName: "backlog_capability_prepare" }),
    backlog_capability_admin: makeAction({ store, logger, toolClass: "admin", toolName: "backlog_capability_admin" }),
  };
}
