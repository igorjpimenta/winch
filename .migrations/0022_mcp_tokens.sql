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
CREATE UNIQUE INDEX `uq_mcp_tokens_hash` ON `mcp_tokens` (`token_hash`);