CREATE TABLE `base_domains` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`zone_id` text NOT NULL,
	`token_encrypted` blob,
	`status` text DEFAULT 'pending' NOT NULL,
	`error` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `base_domains_name_unique` ON `base_domains` (`name`);--> statement-breakpoint
CREATE TABLE `project_domains` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`host` text NOT NULL,
	`mode` text DEFAULT 'serve' NOT NULL,
	`is_main` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`error` text,
	`cert_name` text,
	`dns_record` text DEFAULT 'manual' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_domains_host_unique` ON `project_domains` (`host`);--> statement-breakpoint
DROP INDEX `projects_subdomain_unique`;--> statement-breakpoint
ALTER TABLE `projects` ADD `base_domain_id` integer REFERENCES base_domains(id);--> statement-breakpoint
ALTER TABLE `projects` ADD `default_domain_mode` text DEFAULT 'serve' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `options` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `deploy_hook_hash` text;--> statement-breakpoint
CREATE UNIQUE INDEX `projects_deploy_hook_hash_unique` ON `projects` (`deploy_hook_hash`);