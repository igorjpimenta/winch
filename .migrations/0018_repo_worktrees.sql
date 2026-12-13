CREATE TABLE `checkouts` (
	`item_id` text PRIMARY KEY NOT NULL,
	`remote_id` text NOT NULL,
	`path` text NOT NULL,
	`branch` text NOT NULL,
	`base` text NOT NULL,
	`state` text DEFAULT 'bound' NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `workspaces`(`item_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`remote_id`) REFERENCES `remotes`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "checkouts_state" CHECK("checkouts"."state" IN ('bound', 'ready', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_checkouts_path` ON `checkouts` (`path`);--> statement-breakpoint
CREATE INDEX `idx_checkouts_remote` ON `checkouts` (`remote_id`);--> statement-breakpoint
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
CREATE TABLE `remotes` (
	`id` text PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`git_dir` text NOT NULL,
	`state` text DEFAULT 'bound' NOT NULL,
	`error` text,
	`last_fetch_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "remotes_state" CHECK("remotes"."state" IN ('bound', 'ready', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_remotes_git_dir` ON `remotes` (`git_dir`);
--> statement-breakpoint
INSERT INTO `capabilities` (`name`, `enabled`, `config_json`, `updated_at`)
VALUES ('repo', 1, '{}', unixepoch() * 1000)
ON CONFLICT(`name`) DO NOTHING;
