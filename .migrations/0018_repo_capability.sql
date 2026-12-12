CREATE TABLE `repos` (
	`item_id` text PRIMARY KEY NOT NULL,
	`remote` text NOT NULL,
	`base` text NOT NULL,
	`path` text NOT NULL,
	`state` text DEFAULT 'bound' NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "repos_state" CHECK("repos"."state" IN ('bound', 'ready', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_repos_path` ON `repos` (`path`);--> statement-breakpoint
CREATE INDEX `idx_repos_state` ON `repos` (`state`);
--> statement-breakpoint
INSERT INTO `capabilities` (`name`, `enabled`, `config_json`, `updated_at`)
VALUES ('repo', 1, '{}', unixepoch() * 1000)
ON CONFLICT(`name`) DO NOTHING;
