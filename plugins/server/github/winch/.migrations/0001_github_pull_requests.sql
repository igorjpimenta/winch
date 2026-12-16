CREATE TABLE `github_pull_requests` (
	`host` text NOT NULL,
	`owner` text NOT NULL,
	`repo` text NOT NULL,
	`number` integer NOT NULL,
	`url` text NOT NULL,
	`state` text NOT NULL,
	`title` text,
	`head` text NOT NULL,
	`base` text NOT NULL,
	`epic_id` text,
	`task_id` text,
	`updated_at` integer NOT NULL,
	`merged_at` integer,
	`closed_at` integer,
	`last_seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`host`, `owner`, `repo`, `number`),
	CONSTRAINT "github_pull_requests_state" CHECK("github_pull_requests"."state" IN ('OPEN', 'MERGED', 'CLOSED'))
);
--> statement-breakpoint
CREATE INDEX `idx_github_prs_task` ON `github_pull_requests` (`task_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_github_prs_updated` ON `github_pull_requests` (`updated_at`);