CREATE TABLE `hitl_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`harness` text NOT NULL,
	`agent_id` text NOT NULL,
	`external_session_id` text NOT NULL,
	`session_id` text NOT NULL,
	`item_id` text NOT NULL,
	`attempt_id` text,
	`admission_id` text,
	`consumer_id` text,
	`tool_use_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`tool_input_json` text NOT NULL,
	`prompt_fingerprint` text,
	`status` text NOT NULL,
	`decision_note` text,
	`decided_by` text,
	`interrupt` integer DEFAULT 0 NOT NULL,
	`response_json` text,
	`waiter_lost_at` integer,
	`decided_at` integer,
	`consumed_at` integer,
	`reused_from` text,
	`created_at` integer NOT NULL,
	`heartbeat_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `work_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attempt_id`) REFERENCES `attempts`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`reused_from`) REFERENCES `hitl_requests`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "hitl_kind" CHECK("hitl_requests"."kind" IN ('permission', 'poll')),
	CONSTRAINT "hitl_status" CHECK("hitl_requests"."status" IN ('pending', 'allowed', 'denied', 'answered', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_hitl_tool_use` ON `hitl_requests` (`harness`,`agent_id`,`external_session_id`,`tool_use_id`);--> statement-breakpoint
CREATE INDEX `idx_hitl_item` ON `hitl_requests` (`item_id`);--> statement-breakpoint
CREATE INDEX `idx_hitl_status` ON `hitl_requests` (`status`,`waiter_lost_at`);--> statement-breakpoint
CREATE INDEX `idx_hitl_carry` ON `hitl_requests` (`item_id`,`agent_id`,`prompt_fingerprint`) WHERE "hitl_requests"."consumed_at" IS NULL AND (("hitl_requests"."kind" = 'permission' AND "hitl_requests"."status" IN ('allowed','denied')) OR ("hitl_requests"."kind" = 'poll' AND "hitl_requests"."status" = 'answered'));--> statement-breakpoint
CREATE INDEX `idx_hitl_pending_takeover` ON `hitl_requests` (`item_id`,`agent_id`,`tool_name`,`prompt_fingerprint`) WHERE "hitl_requests"."status" = 'pending' AND "hitl_requests"."waiter_lost_at" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `work_session_external_ids` (
	`session_id` text NOT NULL,
	`harness` text NOT NULL,
	`agent_id` text NOT NULL,
	`external_session_id` text NOT NULL,
	`is_current` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`harness`, `agent_id`, `external_session_id`),
	FOREIGN KEY (`session_id`) REFERENCES `work_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "wse_current" CHECK("work_session_external_ids"."is_current" IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_wse_current` ON `work_session_external_ids` (`session_id`) WHERE "work_session_external_ids"."is_current" = 1;--> statement-breakpoint
CREATE INDEX `idx_wse_session` ON `work_session_external_ids` (`session_id`);--> statement-breakpoint
INSERT INTO `work_session_external_ids` (`session_id`, `harness`, `agent_id`, `external_session_id`, `is_current`, `created_at`)
SELECT `id`, `harness`, `agent_id`, `external_session_id`, 1, `created_at` FROM `work_sessions`;--> statement-breakpoint
CREATE TABLE `__new_work_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`harness` text NOT NULL,
	`agent_id` text NOT NULL,
	`kind` text DEFAULT 'claim' NOT NULL,
	`parent_session_id` text,
	`created_at` integer NOT NULL,
	`ended_at` integer,
	`deleted_at` integer,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_session_id`) REFERENCES `work_sessions`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "work_sessions_kind" CHECK("__new_work_sessions"."kind" IN ('claim', 'review', 'system', 'fanout'))
);
--> statement-breakpoint
INSERT INTO `__new_work_sessions`("id", "item_id", "harness", "agent_id", "kind", "parent_session_id", "created_at", "ended_at", "deleted_at")
SELECT "id", "item_id", "harness", "agent_id", "kind", "parent_session_id", "created_at", "ended_at", "deleted_at" FROM `work_sessions`;--> statement-breakpoint
DROP TABLE `work_sessions`;--> statement-breakpoint
ALTER TABLE `__new_work_sessions` RENAME TO `work_sessions`;--> statement-breakpoint
CREATE INDEX `idx_sessions_item` ON `work_sessions` (`item_id`);--> statement-breakpoint
CREATE INDEX `idx_sessions_parent` ON `work_sessions` (`parent_session_id`);