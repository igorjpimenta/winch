import { ok, err } from "./shared.js";
import { CAPABILITIES } from "../capabilities/index.js";

export function createCapabilityTools({ store, logger }) {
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
      const name = typeof args?.name === "string" ? args.name.trim() : "";
      const itemId = args?.itemId ?? args?.item_id ?? null;
      if (!name) return err("backlog_capability_read: name is required", "rejected");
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
  };
}
