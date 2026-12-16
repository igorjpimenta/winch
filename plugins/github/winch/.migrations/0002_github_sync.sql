CREATE TABLE `github_poll_leases` (
	`name` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`expires_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `github_sync_cursors` (
	`host` text NOT NULL,
	`owner` text NOT NULL,
	`repo` text NOT NULL,
	`cursor_updated_at` integer,
	`last_synced_at` integer,
	`last_error` text,
	`backoff_until` integer,
	PRIMARY KEY(`host`, `owner`, `repo`)
);
