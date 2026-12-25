CREATE TABLE `database_backup_schedules` (
	`database_id` integer PRIMARY KEY NOT NULL,
	`frequency` text NOT NULL,
	`hour` integer DEFAULT 3 NOT NULL,
	`weekday` integer DEFAULT 0 NOT NULL,
	`keep` integer DEFAULT 7 NOT NULL,
	`last_slot_at` integer NOT NULL,
	FOREIGN KEY (`database_id`) REFERENCES `databases`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `database_backups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`database_id` integer,
	`db_name` text NOT NULL,
	`engine` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`file_name` text,
	`bytes` integer,
	`created_by` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`database_id`) REFERENCES `databases`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `database_backups_database_idx` ON `database_backups` (`database_id`);--> statement-breakpoint
CREATE TABLE `database_restores` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`database_id` integer NOT NULL,
	`backup_id` integer,
	`safety_backup_id` integer,
	`status` text NOT NULL,
	`error` text,
	`created_by` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`database_id`) REFERENCES `databases`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`backup_id`) REFERENCES `database_backups`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`safety_backup_id`) REFERENCES `database_backups`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT OR IGNORE INTO `project_notification_events` (`project_id`, `event`) SELECT `project_id`, 'backup_failed' FROM `project_notification_events` WHERE `event` = 'deploy_failed';
