PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_items` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`parent_id` text,
	`child_key` text,
	`visit_seq` integer DEFAULT 0 NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`acceptance` text,
	`priority` integer DEFAULT 50 NOT NULL,
	`size` text,
	`owner_team` text,
	`created_by` text,
	`execution_kind` text DEFAULT 'manual' NOT NULL,
	`execution_args` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`parent_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "items_kind" CHECK("__new_items"."kind" IN ('epic', 'story', 'task')),
	CONSTRAINT "items_execution_kind" CHECK("__new_items"."execution_kind" IN ('gate', 'manual')),
	CONSTRAINT "items_root" CHECK(("__new_items"."kind" = 'epic' AND "__new_items"."parent_id" IS NULL) OR ("__new_items"."kind" <> 'epic' AND "__new_items"."parent_id" IS NOT NULL))
);
--> statement-breakpoint
UPDATE `items` SET `execution_kind` = 'manual' WHERE `execution_kind` IN ('pipeclaw', 'subagent', 'cli');--> statement-breakpoint
INSERT INTO `__new_items`("id", "kind", "parent_id", "child_key", "visit_seq", "title", "description", "acceptance", "priority", "size", "owner_team", "created_by", "execution_kind", "execution_args", "created_at") SELECT "id", "kind", "parent_id", "child_key", "visit_seq", "title", "description", "acceptance", "priority", "size", "owner_team", "created_by", "execution_kind", "execution_args", "created_at" FROM `items`;--> statement-breakpoint
DROP TABLE `items`;--> statement-breakpoint
ALTER TABLE `__new_items` RENAME TO `items`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_items_child` ON `items` (`parent_id`,`child_key`,`visit_seq`) WHERE "items"."child_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_items_parent` ON `items` (`parent_id`);--> statement-breakpoint
CREATE INDEX `idx_items_kind_created` ON `items` (`kind`,`created_at`);