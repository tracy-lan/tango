DROP TABLE entry_details;
--> statement-breakpoint
DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE words (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sort_order INTEGER NOT NULL,
  kanji TEXT NOT NULL,
  kana TEXT NOT NULL,
  romaji TEXT NOT NULL,
  accent TEXT,
  pos TEXT NOT NULL,
  meaning_zh TEXT NOT NULL,
  example_ja TEXT NOT NULL,
  example_zh TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE progress (
  word_id INTEGER PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'new',
  stage INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER,
  last_reviewed_at INTEGER,
  known_count INTEGER NOT NULL DEFAULT 0,
  unknown_count INTEGER NOT NULL DEFAULT 0,
  fuzzy_count INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE study_days (
  day TEXT PRIMARY KEY,
  seconds REAL NOT NULL DEFAULT 0,
  reviews INTEGER NOT NULL DEFAULT 0,
  words_seen INTEGER NOT NULL DEFAULT 0
);
