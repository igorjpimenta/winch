DROP TABLE IF EXISTS `capabilities`;--> statement-breakpoint
CREATE TABLE `capabilities` (
	`name` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`config_json` text DEFAULT '{}' NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
DROP TABLE IF EXISTS `workspaces`;--> statement-breakpoint
CREATE TABLE `workspaces` (
	`item_id` text PRIMARY KEY NOT NULL,
	`path` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "workspaces_state" CHECK("workspaces"."state" IN ('active', 'draining'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uq_workspaces_path` ON `workspaces` (`path`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_workspaces_state` ON `workspaces` (`state`);--> statement-breakpoint
INSERT INTO `capabilities` (`name`, `enabled`, `config_json`, `updated_at`)
VALUES ('workspace', 1, '{}', unixepoch() * 1000)
ON CONFLICT(`name`) DO NOTHING;
