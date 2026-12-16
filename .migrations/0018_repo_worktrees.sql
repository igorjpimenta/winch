CREATE TABLE `repo_checkouts` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`path` text NOT NULL,
	`branch` text NOT NULL,
	`base` text NOT NULL,
	`state` text DEFAULT 'bound' NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "repo_checkouts_state" CHECK("repo_checkouts"."state" IN ('bound', 'ready', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_repo_checkouts_workspace` ON `repo_checkouts` (`workspace_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_repo_checkouts_path` ON `repo_checkouts` (`path`);--> statement-breakpoint
CREATE INDEX `idx_repo_checkouts_repo` ON `repo_checkouts` (`repo_id`);--> statement-breakpoint
CREATE TABLE `item_capabilities` (
	`item_id` text NOT NULL,
	`name` text NOT NULL,
	`source` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`item_id`, `name`),
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_item_capabilities_name` ON `item_capabilities` (`name`);--> statement-breakpoint
CREATE TABLE `repos` (
	`id` text PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`git_dir` text NOT NULL,
	`state` text DEFAULT 'bound' NOT NULL,
	`error` text,
	`last_fetch_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "repos_state" CHECK("repos"."state" IN ('bound', 'ready', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_repos_git_dir` ON `repos` (`git_dir`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`path` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "workspaces_state" CHECK("__new_workspaces"."state" IN ('active', 'draining'))
);
--> statement-breakpoint
INSERT INTO `__new_workspaces`("id", "item_id", "path", "state", "created_at", "updated_at")
SELECT 'WS-' || lower(hex(randomblob(4))), "item_id", "path", "state", "created_at", "updated_at" FROM `workspaces`;--> statement-breakpoint
DROP TABLE `workspaces`;--> statement-breakpoint
ALTER TABLE `__new_workspaces` RENAME TO `workspaces`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_workspaces_item` ON `workspaces` (`item_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_workspaces_path` ON `workspaces` (`path`);--> statement-breakpoint
CREATE INDEX `idx_workspaces_state` ON `workspaces` (`state`);
--> statement-breakpoint
INSERT INTO `capabilities` (`name`, `enabled`, `config_json`, `updated_at`)
VALUES ('repo', 1, '{}', unixepoch() * 1000)
ON CONFLICT(`name`) DO NOTHING;
