// migrations.js — plugin-owned GitHub tables, applied by the core plugin
// migration runner after core migrations and recorded in plugin_migrations.

export const PLUGIN_VERSION = "2026.12.16-beta.1";

export const migrations = [
  {
    id: "001_github_tokens",
    sql: `CREATE TABLE IF NOT EXISTS github_tokens (
      host TEXT PRIMARY KEY,
      account_login TEXT,
      token_ciphertext TEXT NOT NULL,
      token_iv TEXT NOT NULL,
      token_tag TEXT NOT NULL,
      key_fingerprint TEXT NOT NULL,
      invalidated_at INTEGER,
      invalidated_reason TEXT,
      updated_at INTEGER NOT NULL
    );`,
  },
  {
    id: "002_github_pull_requests",
    sql: `CREATE TABLE IF NOT EXISTS github_pull_requests (
      host TEXT NOT NULL,
      owner TEXT NOT NULL,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      url TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('OPEN','MERGED','CLOSED')),
      title TEXT,
      head TEXT NOT NULL,
      base TEXT NOT NULL,
      epic_id TEXT,
      task_id TEXT,
      updated_at INTEGER NOT NULL,
      merged_at INTEGER,
      closed_at INTEGER,
      last_seen_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(host, owner, repo, number)
    );
    CREATE INDEX IF NOT EXISTS idx_github_prs_task ON github_pull_requests(task_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_github_prs_updated ON github_pull_requests(updated_at);`,
  },
  {
    id: "003_github_sync",
    sql: `CREATE TABLE IF NOT EXISTS github_sync_cursors (
      host TEXT NOT NULL,
      owner TEXT NOT NULL,
      repo TEXT NOT NULL,
      cursor_updated_at INTEGER,
      last_synced_at INTEGER,
      last_error TEXT,
      backoff_until INTEGER,
      PRIMARY KEY(host, owner, repo)
    );
    CREATE TABLE IF NOT EXISTS github_poll_leases (
      name TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );`,
  },
];
