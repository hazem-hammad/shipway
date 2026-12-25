CREATE TABLE `project_previews` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`pr_number` integer NOT NULL,
	`title` text NOT NULL,
	`branch` text NOT NULL,
	`preview_id` integer,
	`status` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`preview_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_previews_pr` ON `project_previews` (`project_id`,`pr_number`);--> statement-breakpoint
ALTER TABLE `projects` ADD `preview_of` integer REFERENCES projects(id) ON DELETE cascade;--> statement-breakpoint
ALTER TABLE `projects` ADD `preview_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `preview_limit` integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `preview_env_encrypted` blob;