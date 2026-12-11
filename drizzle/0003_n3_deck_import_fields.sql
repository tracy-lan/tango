ALTER TABLE words ADD COLUMN freq TEXT;
--> statement-breakpoint
ALTER TABLE words ADD COLUMN audio_file TEXT;
--> statement-breakpoint
ALTER TABLE words ADD COLUMN example_audio_file TEXT;
--> statement-breakpoint
ALTER TABLE progress ADD COLUMN unlocked_day TEXT;
