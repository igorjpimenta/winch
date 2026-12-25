// schema.js — one recursive item tree with lifecycle,
// attempts, sessions, artifacts and an append-only ledger.
//
// Drizzle owns the table/column types, constraints, indexes, generated
// columns and relations; drizzle-kit generates the SQL in .migrations/ from
// this file. The src/store modules query these tables directly.
//
// The tree is `parent_id`: a task can split into subtasks without a schema
// change. `id` is opaque — nothing may parse it; `kind` is the discriminator.

import { sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  uniqueIndex,
  check,
  primaryKey,
} from "drizzle-orm/sqlite-core";

export const ITEM_STATUSES = ["backlog", "ready", "in_progress", "blocked", "review", "done", "cancelled"];
export const EPIC_STATUSES = ITEM_STATUSES;
export const STORY_STATUSES = ITEM_STATUSES;
export const TASK_STATUSES = ITEM_STATUSES;
export const ALL_STATUSES = ITEM_STATUSES;
export const EXECUTION_KINDS = ["approval", "gate", "manual"];
export const ITEM_KINDS = ["epic", "story", "task"];
export const ATTEMPT_STATUSES = ["claimed", "running", "gated", "done", "failed", "released", "cancelled"];
export const SESSION_KINDS = ["claim", "review", "system", "fanout"];
export const WAKE_KINDS = ["task", "story", "append", "review", "unblocked", "poll"];
export const ADMISSION_STATUSES = ["queued", "offered", "accepted", "active", "done", "cancelled", "expired"];
export const EDGE_KINDS = ["depends_on"];
export const DELIVERY_STATUSES = ["pending", "delivering", "delivered", "dead", "cancelled"];
export const WEBHOOK_STATES = ["active", "suspect", "disabled"];
export const USAGE_SOURCES = ["api"];
export const APPROVAL_STATUSES = ["pending", "approved", "denied"];
export const APPROVAL_STAGES = ["owner", "human", "mirror", "resolved"];
export const APPROVAL_DECISIONS = ["approved", "denied"];

const inList = (values) => sql.raw(values.map((v) => `'${v}'`).join(", "));

export const items = sqliteTable("items", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  parentId: text("parent_id").references(() => items.id, { onDelete: "cascade" }),
  childKey: text("child_key"),
  visitSeq: integer("visit_seq").notNull().default(0),
  title: text("title").notNull(),
  description: text("description"),
  acceptance: text("acceptance"),
  priority: integer("priority").notNull().default(50),
  size: text("size"),
  ownerTeam: text("owner_team"),
  // Agent that planned the ticket; the dispatcher wakes it for the review.
  createdBy: text("created_by"),
  executionKind: text("execution_kind").notNull().default("manual"),
  executionArgs: text("execution_args").notNull().default("{}"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  check("items_kind", sql`${table.kind} IN (${inList(ITEM_KINDS)})`),
  check("items_execution_kind", sql`${table.executionKind} IN (${inList(EXECUTION_KINDS)})`),
  check("items_root", sql`(${table.kind} = 'epic' AND ${table.parentId} IS NULL) OR (${table.kind} = 'task' AND ${table.executionKind} = 'approval' AND ${table.parentId} IS NULL) OR (${table.kind} <> 'epic' AND ${table.parentId} IS NOT NULL)`),
  uniqueIndex("uq_items_child").on(table.parentId, table.childKey, table.visitSeq).where(sql`${table.childKey} IS NOT NULL`),
  index("idx_items_parent").on(table.parentId),
  index("idx_items_kind_created").on(table.kind, table.createdAt),
]);

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  path: text("path").notNull(),
  state: text("state").notNull().default("active"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  uniqueIndex("uq_workspaces_item").on(table.itemId),
  uniqueIndex("uq_workspaces_path").on(table.path),
  check("workspaces_state", sql`${table.state} IN ('active', 'draining')`),
  index("idx_workspaces_state").on(table.state),
]);

// A repository is shared: one bare clone per canonical key, reused by every
// task bound to it, and every checkout names the row it came from. Its lifetime
// is the repository's, not the task's.
export const repos = sqliteTable("repos", {
  id: text("id").primaryKey(),
  url: text("url").notNull(),
  gitDir: text("git_dir").notNull(),
  state: text("state").notNull().default("bound"),
  error: text("error"),
  lastFetchAt: integer("last_fetch_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  uniqueIndex("uq_repos_git_dir").on(table.gitDir),
  check("repos_state", sql`${table.state} IN ('bound', 'ready', 'failed')`),
]);

// The worktree belongs to the workspace that holds the directory, not to the
// item: one row per workspace, cascading with it. `state` describes the last
// checkout winch ran; `exists` in the read is the only live truth, so an agent
// that creates the worktree itself needs no write here.
export const repoCheckouts = sqliteTable("repo_checkouts", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  repoId: text("repo_id").notNull().references(() => repos.id, { onDelete: "restrict", onUpdate: "cascade" }),
  path: text("path").notNull(),
  branch: text("branch").notNull(),
  base: text("base").notNull(),
  state: text("state").notNull().default("bound"),
  error: text("error"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  uniqueIndex("uq_repo_checkouts_workspace").on(table.workspaceId),
  uniqueIndex("uq_repo_checkouts_path").on(table.path),
  index("idx_repo_checkouts_repo").on(table.repoId),
  check("repo_checkouts_state", sql`${table.state} IN ('bound', 'ready', 'failed')`),
]);

export const itemState = sqliteTable("item_state", {
  itemId: text("item_id").primaryKey().references(() => items.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull().default(0),
  status: text("status").notNull(),
  stateJson: text("state_json").notNull().default("{}"),
  waitKind: text("wait_kind").generatedAlwaysAs(sql`json_extract(${sql.identifier("state_json")}, '$.wait.kind')`, { mode: "virtual" }),
  currentChildKey: text("current_child_key").generatedAlwaysAs(sql`json_extract(${sql.identifier("state_json")}, '$.currentChildKey')`, { mode: "virtual" }),
  assigneeHarness: text("assignee_harness"),
  assigneeAgent: text("assignee_agent"),
  updatedAt: integer("updated_at").notNull(),
  closedAt: integer("closed_at"),
  deletedAt: integer("deleted_at"),
}, (table) => [
  check("item_state_status", sql`${table.status} IN (${inList(ALL_STATUSES)})`),
  check("item_state_assignment_pair", sql`(${table.assigneeHarness} IS NULL) = (${table.assigneeAgent} IS NULL)`),
  check("item_state_human_pair", sql`(${table.assigneeAgent} IS 'human') = (${table.assigneeHarness} IS 'human_in_the_loop')`),
  check("item_state_ready_assigned", sql`${table.status} <> 'ready' OR (${table.assigneeHarness} IS NOT NULL AND ${table.assigneeAgent} IS NOT NULL)`),
  index("idx_state_ready").on(table.status, table.assigneeHarness, table.assigneeAgent),
  index("idx_state_updated").on(table.updatedAt),
  index("idx_state_deleted").on(table.deletedAt),
]);

export const itemTags = sqliteTable("item_tags", {
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  tag: text("tag").notNull(),
  source: text("source"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.itemId, table.tag] }),
  index("idx_tags_tag").on(table.tag),
]);

// A requirement the record declares, not an allocation: the row exists from
// plan time, and whether the deployment can satisfy it is a separate fact
// (`capabilities_missing` on the item view). Nothing here creates a directory
// or a worktree.
export const itemCapabilities = sqliteTable("item_capabilities", {
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  source: text("source"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.itemId, table.name] }),
  index("idx_item_capabilities_name").on(table.name),
]);

export const capabilities = sqliteTable("capabilities", {
  name: text("name").primaryKey(),
  enabled: integer("enabled").notNull().default(1),
  configJson: text("config_json").notNull().default("{}"),
  updatedAt: integer("updated_at").notNull(),
});

export const mcpTokens = sqliteTable("mcp_tokens", {
  id: text("id").primaryKey(),
  name: text("name").notNull().default(""),
  tokenHash: text("token_hash").notNull(),
  profile: text("profile").notNull(),
  createdAt: integer("created_at").notNull(),
  revokedAt: integer("revoked_at"),
}, (table) => [
  uniqueIndex("uq_mcp_tokens_hash").on(table.tokenHash),
  check("mcp_tokens_profile_nonempty", sql`length(${table.profile}) > 0`),
]);

export const toolApprovals = sqliteTable("tool_approvals", {
  id: text("id").primaryKey(),
  fingerprint: text("fingerprint").notNull(),
  toolName: text("tool_name").notNull(),
  argsJson: text("args_json").notNull(),
  argsHash: text("args_hash").notNull(),
  originHarness: text("origin_harness").notNull(),
  originAgent: text("origin_agent").notNull(),
  originSession: text("origin_session").notNull(),
  targetItemId: text("target_item_id").references(() => items.id, { onDelete: "set null" }),
  hitlItemId: text("hitl_item_id").notNull().references(() => items.id, { onDelete: "restrict" }),
  serverId: text("server_id").notNull(),
  status: text("status").notNull().default("pending"),
  stage: text("stage").notNull().default("owner"),
  ownerAgent: text("owner_agent"),
  ownerHarness: text("owner_harness"),
  ownerDecision: text("owner_decision"),
  ownerConfidence: real("owner_confidence"),
  ownerNote: text("owner_note"),
  ownerAnsweredAt: integer("owner_answered_at"),
  confidenceThreshold: real("confidence_threshold").notNull().default(0.8),
  humanDecision: text("human_decision"),
  humanDecider: text("human_decider"),
  humanNote: text("human_note"),
  humanDecidedAt: integer("human_decided_at"),
  escalationReason: text("escalation_reason"),
  escalatedAt: integer("escalated_at"),
  expiresAt: integer("expires_at"),
  requestedAt: integer("requested_at").notNull(),
  decidedAt: integer("decided_at"),
  decider: text("decider"),
  decisionNote: text("decision_note"),
  consumedAt: integer("consumed_at"),
}, (table) => [
  check("tool_approvals_status", sql`${table.status} IN (${inList(APPROVAL_STATUSES)})`),
  check("tool_approvals_stage", sql`${table.stage} IN (${inList(APPROVAL_STAGES)})`),
  check("tool_approvals_owner_decision", sql`${table.ownerDecision} IS NULL OR ${table.ownerDecision} IN (${inList(APPROVAL_DECISIONS)})`),
  check("tool_approvals_human_decision", sql`${table.humanDecision} IS NULL OR ${table.humanDecision} IN (${inList(APPROVAL_DECISIONS)})`),
  check("tool_approvals_threshold", sql`${table.confidenceThreshold} >= 0 AND ${table.confidenceThreshold} <= 1`),
  check("tool_approvals_owner_confidence", sql`${table.ownerConfidence} IS NULL OR (${table.ownerConfidence} >= 0 AND ${table.ownerConfidence} <= 1)`),
  uniqueIndex("uq_tool_approvals_pending_fingerprint").on(table.fingerprint).where(sql`${table.status} = 'pending'`),
  index("idx_tool_approvals_hitl").on(table.hitlItemId),
  index("idx_tool_approvals_fingerprint").on(table.fingerprint, table.status),
  index("idx_tool_approvals_stage").on(table.stage, table.status, table.expiresAt),
]);

export const mcpRuntimeEndpoints = sqliteTable("mcp_runtime_endpoints", {
  id: text("id").primaryKey(),
  baseUrl: text("base_url").notNull(),
  token: text("token").notNull(),
  pid: integer("pid"),
  startedAt: integer("started_at").notNull(),
});

export const workSessions = sqliteTable("work_sessions", {
  id: text("id").primaryKey(),
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  harness: text("harness").notNull(),
  agentId: text("agent_id").notNull(),
  externalSessionId: text("external_session_id").notNull(),
  sessionKey: text("session_key").generatedAlwaysAs(
    sql`${sql.identifier("harness")} || ':' || ${sql.identifier("agent_id")} || ':' || ${sql.identifier("external_session_id")}`,
    { mode: "virtual" },
  ),
  kind: text("kind").notNull().default("claim"),
  parentSessionId: text("parent_session_id").references(() => workSessions.id, { onDelete: "set null" }),
  createdAt: integer("created_at").notNull(),
  endedAt: integer("ended_at"),
  deletedAt: integer("deleted_at"),
}, (table) => [
  check("work_sessions_kind", sql`${table.kind} IN (${inList(SESSION_KINDS)})`),
  uniqueIndex("uq_sessions_identity").on(table.harness, table.agentId, table.externalSessionId),
  index("idx_sessions_item").on(table.itemId),
  index("idx_sessions_parent").on(table.parentSessionId),
]);

export const attempts = sqliteTable("attempts", {
  id: text("id").primaryKey(),
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  attemptNo: integer("attempt_no").notNull(),
  sessionId: text("session_id").notNull().references(() => workSessions.id, { onDelete: "restrict" }),
  consumerId: text("consumer_id"),
  ownerInstance: text("owner_instance"),
  leaseEpoch: integer("lease_epoch").notNull().default(0),
  status: text("status").notNull(),
  claimedAt: integer("claimed_at").notNull(),
  heartbeatAt: integer("heartbeat_at"),
  leaseSeconds: integer("lease_seconds").notNull(),
  expiresAt: integer("expires_at").generatedAlwaysAs(
    sql`COALESCE(${sql.identifier("heartbeat_at")}, ${sql.identifier("claimed_at")}) + ${sql.identifier("lease_seconds")} * 1000`,
    { mode: "virtual" },
  ),
  endedAt: integer("ended_at"),
  resultJson: text("result_json"),
  resultSummary: text("result_summary").generatedAlwaysAs(sql`json_extract(${sql.identifier("result_json")}, '$.summary')`, { mode: "virtual" }),
  errorType: text("error_type"),
  gateRecordJson: text("gate_record_json"),
  gateType: text("gate_type").generatedAlwaysAs(sql`json_extract(${sql.identifier("gate_record_json")}, '$.type')`, { mode: "virtual" }),
}, (table) => [
  check("attempts_status", sql`${table.status} IN (${inList(ATTEMPT_STATUSES)})`),
  uniqueIndex("uq_attempt_item_no").on(table.itemId, table.attemptNo),
  index("idx_attempt_session").on(table.sessionId),
  uniqueIndex("uq_attempt_live").on(table.itemId).where(sql`${table.endedAt} IS NULL`),
  index("idx_attempts_expiry").on(table.status, table.expiresAt),
]);

export const artifacts = sqliteTable("artifacts", {
  id: text("id").primaryKey(),
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  attemptId: text("attempt_id").references(() => attempts.id, { onDelete: "set null" }),
  kind: text("kind").notNull(),
  uri: text("uri").notNull(),
  sha256: text("sha256"),
  label: text("label"),
  createdAt: integer("created_at").notNull(),
  deletedAt: integer("deleted_at"),
}, (table) => [
  uniqueIndex("uq_artifacts_uri").on(table.uri),
  index("idx_artifacts_item").on(table.itemId),
  index("idx_artifacts_attempt").on(table.attemptId),
]);

export const itemEvents = sqliteTable("item_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "restrict" }),
  attemptId: text("attempt_id").references(() => attempts.id, { onDelete: "set null" }),
  sessionId: text("session_id").references(() => workSessions.id, { onDelete: "set null" }),
  fromStatus: text("from_status"),
  toStatus: text("to_status").notNull(),
  kind: text("kind"),
  actor: text("actor"),
  note: text("note"),
  payloadJson: text("payload_json"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  index("idx_item_events_item").on(table.itemId),
  index("idx_item_events_created").on(table.createdAt),
]);

export const usageEvents = sqliteTable("usage_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "restrict" }),
  sessionId: text("session_id").references(() => workSessions.id, { onDelete: "set null" }),
  attemptId: text("attempt_id").references(() => attempts.id, { onDelete: "set null" }),
  harness: text("harness").notNull(),
  agentId: text("agent_id").notNull(),
  externalSessionId: text("external_session_id").notNull(),
  model: text("model"),
  tokensIn: integer("tokens_in"),
  tokensOut: integer("tokens_out"),
  cacheRead: integer("cache_read"),
  costUsd: real("cost_usd"),
  toolCalls: integer("tool_calls"),
  source: text("source").notNull().default("api"),
  turnRef: text("turn_ref"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  check("usage_source", sql`${table.source} IN (${inList(USAGE_SOURCES)})`),
  check("usage_nonneg", sql`(${table.tokensIn} IS NULL OR ${table.tokensIn} >= 0) AND (${table.tokensOut} IS NULL OR ${table.tokensOut} >= 0) AND (${table.cacheRead} IS NULL OR ${table.cacheRead} >= 0) AND (${table.costUsd} IS NULL OR ${table.costUsd} >= 0) AND (${table.toolCalls} IS NULL OR ${table.toolCalls} >= 0)`),
  index("idx_usage_item").on(table.itemId),
  index("idx_usage_session").on(table.sessionId),
  index("idx_usage_attempt").on(table.attemptId),
  index("idx_usage_created").on(table.createdAt),
  index("idx_usage_identity").on(table.harness, table.agentId, table.externalSessionId),
  uniqueIndex("uq_usage_turn").on(table.harness, table.agentId, table.externalSessionId, table.turnRef).where(sql`${table.turnRef} IS NOT NULL`),
]);

export const toolEvents = sqliteTable("tool_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemId: text("item_id").references(() => items.id, { onDelete: "set null" }),
  sessionId: text("session_id").references(() => workSessions.id, { onDelete: "set null" }),
  attemptId: text("attempt_id").references(() => attempts.id, { onDelete: "set null" }),
  harness: text("harness").notNull(),
  agentId: text("agent_id").notNull(),
  externalSessionId: text("external_session_id").notNull(),
  tool: text("tool").notNull(),
  command: text("command").notNull(),
  callRef: text("call_ref"),
  source: text("source").notNull().default("hook"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  index("idx_tool_events_item").on(table.itemId),
  index("idx_tool_events_session").on(table.sessionId),
  index("idx_tool_events_attempt").on(table.attemptId),
  index("idx_tool_events_created").on(table.createdAt),
  index("idx_tool_events_identity").on(table.harness, table.agentId, table.externalSessionId),
  uniqueIndex("uq_tool_events_call").on(table.harness, table.agentId, table.externalSessionId, table.tool, table.callRef).where(sql`${table.callRef} IS NOT NULL`),
]);

export const itemEdges = sqliteTable("item_edges", {
  fromItemId: text("from_item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  toItemId: text("to_item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  kind: text("kind").notNull().default("depends_on"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.fromItemId, table.toItemId, table.kind] }),
  check("item_edges_kind", sql`${table.kind} IN (${inList(EDGE_KINDS)})`),
  index("idx_edges_from").on(table.fromItemId),
  index("idx_edges_to").on(table.toItemId),
]);

export const admissionQueue = sqliteTable("admission_queue", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  harness: text("harness").notNull(),
  agentId: text("agent_id").notNull(),
  status: text("status").notNull().default("queued"),
  eventId: integer("event_id"),
  createdAt: integer("created_at").notNull(),
  endedAt: integer("ended_at"),
}, (table) => [
  check("admission_kind", sql`${table.kind} IN (${inList(WAKE_KINDS)})`),
  check("admission_status", sql`${table.status} IN (${inList(ADMISSION_STATUSES)})`),
  uniqueIndex("uq_admission_live").on(table.itemId, table.harness).where(sql`${table.endedAt} IS NULL`),
  index("idx_admission_harness").on(table.status, table.harness, table.createdAt),
  index("idx_admission_global").on(table.status, table.createdAt),
  index("idx_admission_item").on(table.itemId),
]);

export const admissionAttempts = sqliteTable("admission_attempts", {
  admissionId: text("admission_id").notNull().references(() => admissionQueue.id, { onDelete: "cascade" }),
  attemptNo: integer("attempt_no").notNull(),
  executorId: text("executor_id"),
  consumerId: text("consumer_id"),
  activeConsumerId: text("active_consumer_id"),
  leaseEpoch: integer("lease_epoch").notNull().default(0),
  leaseUntil: integer("lease_until"),
  offeredAt: integer("offered_at").notNull(),
  acceptedAt: integer("accepted_at"),
  endedAt: integer("ended_at"),
}, (table) => [
  primaryKey({ columns: [table.admissionId, table.attemptNo] }),
  uniqueIndex("uq_admission_attempt_live").on(table.admissionId).where(sql`${table.endedAt} IS NULL`),
  index("idx_admission_attempts_executor").on(table.executorId, table.endedAt),
]);

export const webhooks = sqliteTable("webhooks", {
  topic: text("topic").notNull(),
  id: text("id").notNull(),
  harness: text("harness"),
  executorId: text("executor_id"),
  url: text("url").notNull(),
  bearer: text("bearer").notNull(),
  timeoutMs: integer("timeout_ms"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  lastSeenAt: integer("last_seen_at").notNull(),
  instanceId: text("instance_id"),
  generation: integer("generation").notNull().default(0),
  state: text("state").notNull().default("active"),
  failureCount: integer("failure_count").notNull().default(0),
  lastError: text("last_error"),
  disabledAt: integer("disabled_at"),
  leaseUntil: integer("lease_until"),
  managed: integer("managed").notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.topic, table.id] }),
  check("webhooks_state", sql`${table.state} IN (${inList(WEBHOOK_STATES)})`),
  index("idx_webhooks_topic_harness").on(table.topic, table.harness, table.state, table.lastSeenAt),
]);

export const dispatchEvents = sqliteTable("dispatch_events", {
  id: text("id").primaryKey(),
  admissionId: text("admission_id").notNull().references(() => admissionQueue.id, { onDelete: "cascade" }),
  attemptNo: integer("attempt_no").notNull(),
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  sourceEventId: integer("source_event_id"),
  payloadJson: text("payload_json").notNull().default("{}"),
  createdAt: integer("created_at").notNull(),
  publishedAt: integer("published_at"),
}, (table) => [
  uniqueIndex("uq_dispatch_event_attempt").on(table.admissionId, table.attemptNo),
  index("idx_dispatch_events_created").on(table.createdAt),
]);

export const webhookDeliveries = sqliteTable("webhook_deliveries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  admissionId: text("admission_id").notNull().references(() => admissionQueue.id, { onDelete: "cascade" }),
  attemptNo: integer("attempt_no").notNull(),
  eventId: text("event_id"),
  consumerId: text("consumer_id").notNull(),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAt: integer("next_at").notNull(),
  lastStatus: integer("last_status"),
  lastError: text("last_error"),
  deliveredAt: integer("delivered_at"),
  settledAt: integer("settled_at"),
  deadAt: integer("dead_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  check("delivery_status", sql`${table.status} IN (${inList(DELIVERY_STATUSES)})`),
  uniqueIndex("uq_delivery_grain").on(table.admissionId, table.attemptNo, table.consumerId),
  index("idx_delivery_due").on(table.status, table.nextAt),
  index("idx_delivery_attempt").on(table.admissionId, table.attemptNo),
  index("idx_delivery_event").on(table.eventId, table.consumerId),
]);

export const resumeDeliveries = sqliteTable("resume_deliveries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemId: text("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  attemptNo: integer("attempt_no"),
  attemptKey: text("attempt_key").notNull(),
  consumerId: text("consumer_id").notNull(),
  handedAt: integer("handed_at").notNull(),
  settledAt: integer("settled_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  uniqueIndex("uq_resume_grain").on(table.itemId, table.attemptKey, table.consumerId),
  index("idx_resume_consumer").on(table.consumerId, table.handedAt),
]);

export const webhookDeliveryAttempts = sqliteTable("webhook_delivery_attempts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  deliveryId: integer("delivery_id").notNull().references(() => webhookDeliveries.id, { onDelete: "cascade" }),
  attemptNo: integer("attempt_no").notNull(),
  status: text("status").notNull(),
  responseStatus: integer("response_status"),
  error: text("error"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  index("idx_delivery_attempts_delivery").on(table.deliveryId, table.attemptNo),
]);

export const pluginMigrations = sqliteTable("plugin_migrations", {
  plugin: text("plugin").notNull(),
  migrationId: text("migration_id").notNull(),
  checksum: text("checksum").notNull(),
  appliedAt: integer("applied_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.plugin, table.migrationId] }),
  index("idx_plugin_migrations_plugin").on(table.plugin),
]);
