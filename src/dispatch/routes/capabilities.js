// routes/capabilities.js — capability toggle listing and per-item capability
// reads for adapters.

import { sendJson } from "../http.js";

export function createCapabilityRoutes({ store, unauthorized }) {
  return {
    async handle(req, res, url) {
      if (req.method === "GET" && url.pathname === "/capabilities") {
        if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
        const rows = store.capability.list()
          .filter((row) => row.known)
          .map(({ name, enabled }) => ({ name, enabled }));
        sendJson(res, 200, rows);
        return true;
      }
      if (req.method === "GET" && url.pathname.startsWith("/capabilities/")) {
        if (unauthorized(req)) { sendJson(res, 401, { error: "unauthorized" }); return true; }
        const name = decodeURIComponent(url.pathname.slice("/capabilities/".length));
        const itemId = url.searchParams.get("item");
        if (!name || !itemId) {
          sendJson(res, 400, { error: "capability read requires /capabilities/:name?item=ITEM" });
          return true;
        }
        if (!store.itemKindOf(itemId)) { sendJson(res, 404, { error: `not found: ${itemId}` }); return true; }
        const read = store.capability.read(name, itemId);
        if (!read) { sendJson(res, 404, { error: `unknown capability: ${name}` }); return true; }
        sendJson(res, 200, read);
        return true;
      }
      return false;
    },
  };
}
