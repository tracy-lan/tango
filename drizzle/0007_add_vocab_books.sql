ALTER TABLE words ADD COLUMN book text NOT NULL DEFAULT 'N3';
--> statement-breakpoint
ALTER TABLE settings ADD COLUMN current_book text NOT NULL DEFAULT 'N3';
