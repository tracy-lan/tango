CREATE TABLE `settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`daily_goal` integer DEFAULT 20 NOT NULL,
	`countdown_seconds` integer DEFAULT 5 NOT NULL
);
