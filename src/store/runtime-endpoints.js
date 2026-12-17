// Loopback notify endpoints registered by running MCP HTTP servers. Rows are
// ephemeral lifecycle records: upserted on listen and removed on close.

export function createRuntimeEndpointApi({ core }) {
  const { db, now } = core;

  function rowView(row) {
    if (!row) return null;
    return {
      id: row.id,
      baseUrl: row.base_url,
      token: row.token,
      pid: row.pid ?? null,
      startedAt: row.started_at,
    };
  }

  function get(id) {
    return rowView(db.prepare("SELECT * FROM mcp_runtime_endpoints WHERE id=?").get(String(id)));
  }

  return {
    get,
    upsert({ id, baseUrl, token, pid = null, startedAt = null } = {}) {
      if (typeof id !== "string" || !id.trim()) throw new Error("runtime endpoint requires an id");
      if (typeof baseUrl !== "string" || !baseUrl.trim()) throw new Error("runtime endpoint requires a baseUrl");
      if (typeof token !== "string" || !token.trim()) throw new Error("runtime endpoint requires a token");
      const at = startedAt ?? now();
      db.prepare(`
        INSERT INTO mcp_runtime_endpoints(id, base_url, token, pid, started_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url, token=excluded.token,
          pid=excluded.pid, started_at=excluded.started_at
      `).run(id.trim(), baseUrl.trim(), token, pid, at);
      return get(id.trim());
    },
    remove(id) {
      return db.prepare("DELETE FROM mcp_runtime_endpoints WHERE id=?").run(String(id)).changes > 0;
    },
    list() {
      return db.prepare("SELECT * FROM mcp_runtime_endpoints ORDER BY started_at ASC, id ASC").all().map(rowView);
    },
  };
}
