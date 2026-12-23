// Hashed profile tokens: raw secrets are handed out once and only their
// SHA-256 digest is persisted. Revocation is a timestamp update so the next
// request sees it without a restart.

import { createHash, randomBytes } from "node:crypto";
import { newMcpTokenId } from "./ids.js";

const PROFILE_TOKEN_RE = /^wmcp_[A-Za-z0-9_-]{43}$/;

export function hashMcpToken(raw) {
  return createHash("sha256").update(String(raw), "utf8").digest("hex");
}

function profileName(raw) {
  if (typeof raw !== "string") throw new Error("winch: profile must be a non-empty string");
  const name = raw.trim();
  if (!name) throw new Error("winch: profile must be a non-empty string");
  return name;
}

function rowView(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    profile: row.profile,
    createdAt: row.created_at,
    revokedAt: row.revoked_at ?? null,
  };
}

export function createMcpTokenApi({ core }) {
  const { db, now } = core;

  function add({ name = "", profile } = {}) {
    const label = String(name ?? "");
    const profileNameValue = profileName(profile);
    const raw = `wmcp_${randomBytes(32).toString("base64url")}`;
    const id = newMcpTokenId();
    const createdAt = now();
    db.prepare(`
      INSERT INTO mcp_tokens(id, name, token_hash, profile, created_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, NULL)
    `).run(id, label, hashMcpToken(raw), profileNameValue, createdAt);
    return { token: raw, ...rowView(db.prepare("SELECT * FROM mcp_tokens WHERE id=?").get(id)) };
  }

  function list() {
    return db.prepare("SELECT * FROM mcp_tokens ORDER BY created_at ASC, id ASC").all().map(rowView);
  }

  function get(id) {
    return rowView(db.prepare("SELECT * FROM mcp_tokens WHERE id=?").get(String(id)));
  }

  function revoke(id) {
    const at = now();
    const result = db.prepare("UPDATE mcp_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL")
      .run(at, String(id));
    if (result.changes === 0) return null;
    return rowView(db.prepare("SELECT * FROM mcp_tokens WHERE id=?").get(String(id)));
  }

  function findByToken(raw) {
    if (typeof raw !== "string" || !PROFILE_TOKEN_RE.test(raw)) return null;
    const row = db.prepare("SELECT * FROM mcp_tokens WHERE token_hash=? AND revoked_at IS NULL")
      .get(hashMcpToken(raw));
    return row ? { ...rowView(row) } : null;
  }

  return { add, list, get, revoke, findByToken };
}

export { PROFILE_TOKEN_RE };
