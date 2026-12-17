import { test } from "node:test";
import assert from "node:assert/strict";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { getTableName } from "drizzle-orm";
import {
  githubTokens,
  githubPullRequests,
  githubSyncCursors,
  githubPollLeases,
} from "../../../../../../plugins/server/github/winch/schema.js";

test("github tables declare their columns", () => {
  assert.equal(getTableName(githubTokens), "github_tokens");
  assert.deepEqual(getTableConfig(githubTokens).columns.map((c) => c.name), [
    "host", "account_login", "token_ciphertext", "token_iv", "token_tag",
    "key_fingerprint", "invalidated_at", "invalidated_reason", "updated_at",
  ]);
  assert.equal(getTableName(githubPullRequests), "github_pull_requests");
  assert.deepEqual(getTableConfig(githubPullRequests).columns.map((c) => c.name), [
    "host", "owner", "repo", "number", "url", "state", "title", "head", "base",
    "epic_id", "task_id", "updated_at", "merged_at", "closed_at", "last_seen_at", "created_at",
  ]);
  assert.equal(getTableName(githubSyncCursors), "github_sync_cursors");
  assert.deepEqual(getTableConfig(githubSyncCursors).columns.map((c) => c.name), [
    "host", "owner", "repo", "cursor_updated_at", "last_synced_at", "last_error", "backoff_until",
  ]);
  assert.equal(getTableName(githubPollLeases), "github_poll_leases");
  assert.deepEqual(getTableConfig(githubPollLeases).columns.map((c) => c.name), [
    "name", "owner", "expires_at", "updated_at",
  ]);
});

test("github tables carry their keys, check and indexes", () => {
  const tokenConfig = getTableConfig(githubTokens);
  assert.equal(tokenConfig.columns.find((c) => c.name === "host").primary, true);

  const prConfig = getTableConfig(githubPullRequests);
  assert.deepEqual(prConfig.primaryKeys[0].columns.map((c) => c.name), ["host", "owner", "repo", "number"]);
  assert.deepEqual(prConfig.checks.map((c) => c.name), ["github_pull_requests_state"]);
  assert.deepEqual(prConfig.indexes.map((i) => i.config.name), ["idx_github_prs_task", "idx_github_prs_updated"]);

  assert.deepEqual(getTableConfig(githubSyncCursors).primaryKeys[0].columns.map((c) => c.name), ["host", "owner", "repo"]);
  assert.equal(getTableConfig(githubPollLeases).columns.find((c) => c.name === "name").primary, true);
});
