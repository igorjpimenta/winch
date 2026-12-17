CREATE TABLE `tool_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_id` text,
	`session_id` text,
	`attempt_id` text,
	`harness` text NOT NULL,
	`agent_id` text NOT NULL,
	`external_session_id` text NOT NULL,
	`tool` text NOT NULL,
	`command` text NOT NULL,
	`call_ref` text,
	`source` text DEFAULT 'hook' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`session_id`) REFERENCES `work_sessions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`attempt_id`) REFERENCES `attempts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_tool_events_item` ON `tool_events` (`item_id`);--> statement-breakpoint
CREATE INDEX `idx_tool_events_session` ON `tool_events` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_tool_events_attempt` ON `tool_events` (`attempt_id`);--> statement-breakpoint
CREATE INDEX `idx_tool_events_created` ON `tool_events` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_tool_events_identity` ON `tool_events` (`harness`,`agent_id`,`external_session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_tool_events_call` ON `tool_events` (`harness`,`agent_id`,`external_session_id`,`tool`,`call_ref`) WHERE "tool_events"."call_ref" IS NOT NULL;