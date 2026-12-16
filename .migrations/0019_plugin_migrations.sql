CREATE TABLE `plugin_migrations` (
	`plugin` text NOT NULL,
	`migration_id` text NOT NULL,
	`checksum` text NOT NULL,
	`applied_at` integer NOT NULL,
	PRIMARY KEY(`plugin`, `migration_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_plugin_migrations_plugin` ON `plugin_migrations` (`plugin`);