// capability.js — the read a receiver makes after a wake names a capability.
//
// The wake carries names, never data: a path, a checkout or a connection is
// read here, for one item. Read-only by construction, so a receiver may poll
// it without provisioning anything.

import { ok, err } from "./shared.js";

export function createCapabilityTools({ store, logger }) {
  return {
    async backlog_capability_read(args, identity) {
      const name = typeof args?.name === "string" ? args.name.trim() : "";
      const itemId = args?.itemId ?? args?.item_id ?? null;
      if (!name) return err("backlog_capability_read: name is required", "rejected");
      if (!itemId) return err("backlog_capability_read: itemId is required", "rejected");
      try {
        if (!store.itemKindOf(itemId)) return err(`backlog_capability_read: not found: ${itemId}`, "not_found", { itemId });
        const read = store.capability.read(name, itemId);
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
