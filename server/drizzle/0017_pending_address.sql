ALTER TABLE `projects` ADD `pending_subdomain` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `pending_base_domain_id` integer REFERENCES base_domains(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `projects` ADD `pending_move_error` text;