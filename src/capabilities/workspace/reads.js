import { existsSync } from "node:fs";

export function createWorkspaceReads({ db }) {
  function get(itemId) {
    return db.prepare("SELECT * FROM workspaces WHERE item_id=?").get(itemId) ?? null;
  }

  function read(itemId) {
    const row = get(itemId);
    if (!row) return { state: null, path: null, since: null, exists: false };
    return { state: row.state, path: row.path, since: row.updated_at, exists: existsSync(row.path) };
  }

  return { get, read };
}
