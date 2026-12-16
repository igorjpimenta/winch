// schema.js — Drizzle schema for GitHub plugin-owned tables. drizzle-kit
// generates the SQL, journal and snapshots under .migrations/ from this file.

import { sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  index,
  primaryKey,
  check,
} from "drizzle-orm/sqlite-core";

export const githubTokens = sqliteTable("github_tokens", {
  host: text("host").primaryKey(),
  accountLogin: text("account_login"),
  tokenCiphertext: text("token_ciphertext").notNull(),
  tokenIv: text("token_iv").notNull(),
  tokenTag: text("token_tag").notNull(),
  keyFingerprint: text("key_fingerprint").notNull(),
  invalidatedAt: integer("invalidated_at"),
  invalidatedReason: text("invalidated_reason"),
  updatedAt: integer("updated_at").notNull(),
});

export const githubPullRequests = sqliteTable("github_pull_requests", {
  host: text("host").notNull(),
  owner: text("owner").notNull(),
  repo: text("repo").notNull(),
  number: integer("number").notNull(),
  url: text("url").notNull(),
  state: text("state").notNull(),
  title: text("title"),
  head: text("head").notNull(),
  base: text("base").notNull(),
  epicId: text("epic_id"),
  taskId: text("task_id"),
  updatedAt: integer("updated_at").notNull(),
  mergedAt: integer("merged_at"),
  closedAt: integer("closed_at"),
  lastSeenAt: integer("last_seen_at").notNull(),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.host, table.owner, table.repo, table.number] }),
  check("github_pull_requests_state", sql`${table.state} IN ('OPEN', 'MERGED', 'CLOSED')`),
  index("idx_github_prs_task").on(table.taskId, table.updatedAt),
  index("idx_github_prs_updated").on(table.updatedAt),
]);

export const githubSyncCursors = sqliteTable("github_sync_cursors", {
  host: text("host").notNull(),
  owner: text("owner").notNull(),
  repo: text("repo").notNull(),
  cursorUpdatedAt: integer("cursor_updated_at"),
  lastSyncedAt: integer("last_synced_at"),
  lastError: text("last_error"),
  backoffUntil: integer("backoff_until"),
}, (table) => [
  primaryKey({ columns: [table.host, table.owner, table.repo] }),
]);

export const githubPollLeases = sqliteTable("github_poll_leases", {
  name: text("name").primaryKey(),
  owner: text("owner").notNull(),
  expiresAt: integer("expires_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
