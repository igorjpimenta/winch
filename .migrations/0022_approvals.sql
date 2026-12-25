CREATE TABLE `mcp_runtime_endpoints` (
	`id` text PRIMARY KEY NOT NULL,
	`base_url` text NOT NULL,
	`token` text NOT NULL,
	`pid` integer,
	`started_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mcp_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`token_hash` text NOT NULL,
	`profile` text NOT NULL,
	`created_at` integer NOT NULL,
	`revoked_at` integer,
	CONSTRAINT "mcp_tokens_profile_nonempty" CHECK(length("mcp_tokens"."profile") > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_mcp_tokens_hash` ON `mcp_tokens` (`token_hash`);--> statement-breakpoint
CREATE TABLE `tool_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`fingerprint` text NOT NULL,
	`tool_name` text NOT NULL,
	`args_json` text NOT NULL,
	`args_hash` text NOT NULL,
	`origin_harness` text NOT NULL,
	`origin_agent` text NOT NULL,
	`origin_session` text NOT NULL,
	`target_item_id` text,
	`hitl_item_id` text NOT NULL,
	`server_id` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`stage` text DEFAULT 'owner' NOT NULL,
	`owner_agent` text,
	`owner_harness` text,
	`owner_decision` text,
	`owner_confidence` real,
	`owner_note` text,
	`owner_answered_at` integer,
	`confidence_threshold` real DEFAULT 0.8 NOT NULL,
	`human_decision` text,
	`human_decider` text,
	`human_note` text,
	`human_decided_at` integer,
	`escalation_reason` text,
	`escalated_at` integer,
	`expires_at` integer,
	`requested_at` integer NOT NULL,
	`decided_at` integer,
	`decider` text,
	`decision_note` text,
	`consumed_at` integer,
	FOREIGN KEY (`target_item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`hitl_item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "tool_approvals_status" CHECK("tool_approvals"."status" IN ('pending', 'approved', 'denied')),
	CONSTRAINT "tool_approvals_stage" CHECK("tool_approvals"."stage" IN ('owner', 'human', 'mirror', 'resolved')),
	CONSTRAINT "tool_approvals_owner_decision" CHECK("tool_approvals"."owner_decision" IS NULL OR "tool_approvals"."owner_decision" IN ('approved', 'denied')),
	CONSTRAINT "tool_approvals_human_decision" CHECK("tool_approvals"."human_decision" IS NULL OR "tool_approvals"."human_decision" IN ('approved', 'denied')),
	CONSTRAINT "tool_approvals_threshold" CHECK("tool_approvals"."confidence_threshold" >= 0 AND "tool_approvals"."confidence_threshold" <= 1),
	CONSTRAINT "tool_approvals_owner_confidence" CHECK("tool_approvals"."owner_confidence" IS NULL OR ("tool_approvals"."owner_confidence" >= 0 AND "tool_approvals"."owner_confidence" <= 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_tool_approvals_pending_fingerprint` ON `tool_approvals` (`fingerprint`) WHERE "tool_approvals"."status" = 'pending';--> statement-breakpoint
CREATE INDEX `idx_tool_approvals_hitl` ON `tool_approvals` (`hitl_item_id`);--> statement-breakpoint
CREATE INDEX `idx_tool_approvals_fingerprint` ON `tool_approvals` (`fingerprint`,`status`);--> statement-breakpoint
CREATE INDEX `idx_tool_approvals_stage` ON `tool_approvals` (`stage`,`status`,`expires_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_admission_queue` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`item_id` text NOT NULL,
	`harness` text NOT NULL,
	`agent_id` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`event_id` integer,
	`created_at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "admission_kind" CHECK("__new_admission_queue"."kind" IN ('task', 'story', 'append', 'review', 'unblocked', 'poll')),
	CONSTRAINT "admission_status" CHECK("__new_admission_queue"."status" IN ('queued', 'offered', 'accepted', 'active', 'done', 'cancelled', 'expired'))
);
--> statement-breakpoint
INSERT INTO `__new_admission_queue`("id", "kind", "item_id", "harness", "agent_id", "status", "event_id", "created_at", "ended_at") SELECT "id", "kind", "item_id", "harness", "agent_id", "status", "event_id", "created_at", "ended_at" FROM `admission_queue`;--> statement-breakpoint
DROP TABLE `admission_queue`;--> statement-breakpoint
ALTER TABLE `__new_admission_queue` RENAME TO `admission_queue`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_admission_live` ON `admission_queue` (`item_id`,`harness`) WHERE "admission_queue"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_admission_harness` ON `admission_queue` (`status`,`harness`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_admission_global` ON `admission_queue` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_admission_item` ON `admission_queue` (`item_id`);--> statement-breakpoint
CREATE TABLE `__new_items` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`parent_id` text,
	`child_key` text,
	`visit_seq` integer DEFAULT 0 NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`acceptance` text,
	`priority` integer DEFAULT 50 NOT NULL,
	`size` text,
	`owner_team` text,
	`created_by` text,
	`execution_kind` text DEFAULT 'manual' NOT NULL,
	`execution_args` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`parent_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "items_kind" CHECK("__new_items"."kind" IN ('epic', 'story', 'task')),
	CONSTRAINT "items_execution_kind" CHECK("__new_items"."execution_kind" IN ('approval', 'gate', 'manual')),
	CONSTRAINT "items_root" CHECK(("__new_items"."kind" = 'epic' AND "__new_items"."parent_id" IS NULL) OR ("__new_items"."kind" = 'task' AND "__new_items"."execution_kind" = 'approval' AND "__new_items"."parent_id" IS NULL) OR ("__new_items"."kind" <> 'epic' AND "__new_items"."parent_id" IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `__new_items`("id", "kind", "parent_id", "child_key", "visit_seq", "title", "description", "acceptance", "priority", "size", "owner_team", "created_by", "execution_kind", "execution_args", "created_at") SELECT "id", "kind", "parent_id", "child_key", "visit_seq", "title", "description", "acceptance", "priority", "size", "owner_team", "created_by", "execution_kind", "execution_args", "created_at" FROM `items`;--> statement-breakpoint
DROP TABLE `items`;--> statement-breakpoint
ALTER TABLE `__new_items` RENAME TO `items`;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_items_child` ON `items` (`parent_id`,`child_key`,`visit_seq`) WHERE "items"."child_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_items_parent` ON `items` (`parent_id`);--> statement-breakpoint
CREATE INDEX `idx_items_kind_created` ON `items` (`kind`,`created_at`);