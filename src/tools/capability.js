import { ok, err } from "./shared.js";
import { CAPABILITIES } from "../capabilities/index.js";

const CLASS_TOOL = {
  read: "backlog_capability_read",
  bind: "backlog_capability_bind",
  prepare: "backlog_capability_prepare",
  admin: "backlog_capability_admin",
};
const ITEM_VERBS = new Set(["bind", "check", "checkout", "provision", "read"]);

function capabilityModule(name) {
  return CAPABILITIES[name] ?? null;
}

function verbsOf(name) {
  return capabilityModule(name)?.meta?.verbs ?? {};
}

function verbNames(name) {
  return Object.keys(verbsOf(name)).sort();
}

function declaredVerbError(name, verb) {
  const names = verbNames(name);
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

function ownershipRefusal(store, name, itemId, identity, { allowUnscoped = false } = {}) {
  if (allowUnscoped) return null;
  const item = store.item.get(itemId);
  if (!item) return err(`${name}: not found: ${itemId}`, "not_found", { capability: name, itemId });
  if (item.assignee_agent !== identity.agent) {
    return err(`${name}: ${itemId} is not assigned to you`, "not_owned", { capability: name, itemId });
  }
  return null;
}

async function runVerb({ store, name, verb, itemId, args, toolClass, identity, toolName }) {
  const meta = capabilityModule(name).meta;
  const verbMeta = verbsOf(name)[verb];
  if (!verbMeta) {
    return err(declaredVerbError(name, verb), "rejected", { capability: name, verb });
  }
  const actualClass = verbMeta.class;
  const admitted = actualClass === toolClass || (toolClass === "admin" && verb === "bind");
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
    const refusal = ownershipRefusal(store, name, itemId, identity, { allowUnscoped: toolClass === "admin" });
    if (refusal) return refusal;
  } else if (itemId) {
    const refusal = ownershipRefusal(store, name, itemId, identity, { allowUnscoped: toolClass === "admin" });
    if (refusal) return refusal;
  }
  const checked = validateVerbArgs(name, verb, verbMeta.args, args);
  if (checked.error) return err(checked.error, "rejected", { capability: name, verb });
  const a = checked.args;

  try {
    if (name === "repo") {
      if (verb === "read") {
        const read = store.capability.read("repo", itemId);
        if (!read) return err(`repo: not found: ${itemId}`, "not_found", { itemId });
        return ok(JSON.stringify(read), { status: "ok", agentId: identity.agent, capability: name, itemId });
      }
      if (verb === "list") {
        const rows = store.repo.list({
          itemId: a.itemId ?? itemId ?? undefined,
          storyId: a.storyId,
          epicId: a.epicId,
        });
        return ok(JSON.stringify(rows), { status: "ok", agentId: identity.agent, capability: name, count: rows.length });
      }
      if (verb === "bind") {
        const key = String(a.remote ?? "").trim();
        if (toolClass !== "admin" && !store.repo.getRepo(key)) {
          return err(
            `repo: ${a.remote} is not a registered remote — ask an operator to add it`,
            "rejected",
            { capability: name, verb, remote: a.remote },
          );
        }
        const row = store.repo.bind({
          itemId,
          remote: a.remote,
          base: a.base,
          branch: a.branch,
          force: a.force ?? false,
        });
        return ok(JSON.stringify({
          itemId,
          state: row.state,
          branch: row.branch,
          base: row.base,
          path: row.path,
          error: row.error ?? null,
        }), { status: "ok", agentId: identity.agent, capability: name, itemId, verb });
      }
      if (verb === "check") {
        const result = store.repo.probe({ itemId, timeoutMs: a.timeoutMs ?? 30_000 });
        return ok(JSON.stringify(result), { status: "ok", agentId: identity.agent, capability: name, itemId, verb, ok: result.ok });
      }
      if (verb === "checkout") {
        const row = await store.repo.checkout({
          itemId,
          force: a.force ?? false,
          timeoutMs: a.timeoutMs ?? 180_000,
        });
        return ok(JSON.stringify({
          itemId,
          state: row.state,
          branch: row.branch,
          base: row.base,
          path: row.path,
          error: row.error ?? null,
        }), { status: "ok", agentId: identity.agent, capability: name, itemId, verb, state: row.state });
      }
      if (verb === "prune") {
        const out = store.repo.prune({
          olderThanMs: a.olderThanMs ?? 0,
          dryRun: a.dryRun ?? false,
          force: a.force ?? false,
        });
        return ok(JSON.stringify(out), { status: "ok", agentId: identity.agent, capability: name, verb });
      }
      if (verb === "remote_add") {
        const out = store.repo.remoteAdd({ remote: a.remote });
        return ok(JSON.stringify(out), { status: "ok", agentId: identity.agent, capability: name, verb });
      }
    }
    if (name === "workspace") {
      if (verb === "provision") {
        store.capability.provision("workspace", itemId);
        const data = store.workspace.read(itemId);
        return ok(JSON.stringify({ itemId, ...data }), { status: "ok", agentId: identity.agent, capability: name, itemId, verb });
      }
    }
    return err(`winch: no handler for ${name} ${verb}`, "error", { capability: name, verb });
  } catch (e) {
    const message = String(e?.message ?? e);
    return err(message.startsWith(`${name}:`) ? message : `${name}: ${message}`, "rejected", { capability: name, verb });
  }
}

function readName(args, toolName) {
  const raw = args?.name ?? args?.capability;
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) return { error: err(`${toolName}: name is required`, "rejected") };
  return { name };
}

export function createCapabilityTools({ store, logger }) {
  function action(toolClass, toolName) {
    return async (args, identity) => {
      try {
        const { name, error } = readName(args, toolName);
        if (error) return error;
        const verbRaw = args?.verb;
        const verb = typeof verbRaw === "string" ? verbRaw.trim() : "";
        if (!verb) return err(`${toolName}: verb is required`, "rejected", { capability: name });
        if (!capabilityModule(name)) {
          return err(`${name}: unknown capability`, "not_found", { capability: name });
        }
        const itemRaw = args?.itemId ?? args?.item;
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

  return {
    async backlog_capability_list(args, identity) {
      try {
        const rows = store.capability.list()
          .filter((row) => row.known)
          .map(({ name, enabled }) => {
            const meta = CAPABILITIES[name]?.meta ?? {};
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

    async backlog_capability_read(args, identity) {
      const { name, error } = readName(args, "backlog_capability_read");
      if (error) return error;
      const verbRaw = args?.verb;
      if (typeof verbRaw === "string" && verbRaw.trim() !== "") {
        if (!capabilityModule(name)) {
          return err(`backlog_capability_read: unknown capability: ${name}`, "not_found", { capability: name });
        }
        const itemRaw = args?.itemId ?? args?.item;
        const itemId = typeof itemRaw === "string" ? itemRaw.trim() : "";
        return runVerb({
          store,
          name,
          verb: verbRaw.trim(),
          itemId: itemId || null,
          args: args?.args,
          toolClass: "read",
          identity,
          toolName: "backlog_capability_read",
        });
      }
      const itemId = args?.itemId ?? args?.item_id ?? null;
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
        if (!capabilityModule(name)) {
          return err(`backlog_capability_describe: unknown capability: ${name}`, "not_found", { capability: name });
        }
        const verbs = verbsOf(name);
        const verbRaw = args?.verb;
        if (typeof verbRaw === "string" && verbRaw.trim() !== "") {
          const verb = verbRaw.trim();
          const verbMeta = verbs[verb];
          if (!verbMeta) {
            return err(declaredVerbError(name, verb), "rejected", { capability: name, verb });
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
