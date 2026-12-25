CREATE TABLE `project_alerts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`part` text NOT NULL,
	`kind` text NOT NULL,
	`since` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_alerts_project_part_unique` ON `project_alerts` (`project_id`,`part`);--> statement-breakpoint
CREATE TABLE `project_usage` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`at` integer NOT NULL,
	`cpu_pct` real,
	`mem_bytes` integer,
	`disk_bytes` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `project_usage_project_at_idx` ON `project_usage` (`project_id`,`at`);--> statement-breakpoint
INSERT OR IGNORE INTO `project_notification_events` (`project_id`, `event`) SELECT `project_id`, 'project_down' FROM `project_notification_events` WHERE `event` = 'deploy_failed';--> statement-breakpoint
INSERT OR IGNORE INTO `project_notification_events` (`project_id`, `event`) SELECT `project_id`, 'project_recovered' FROM `project_notification_events` WHERE `event` = 'deploy_failed';
