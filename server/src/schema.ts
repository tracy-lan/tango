// Drizzle schema for the Tango JLPT 单词卡 space.
//
// `words` is the vocabulary catalog: the egg rolls JLPT 一万词 deck,
// one vocabulary book per JLPT level (N5 807 / N4 757 / N3 1818 /
// N2 3214 / N1 4058 words). N3 was imported first (see n3words.ts);
// the other books (jlptbooks.ts) import lazily the first time each is
// selected, so existing N3 word ids and progress are never disturbed.
// `book` is the word's level; `freq` is the source frequency tier
// （高频/中频/低频， null for N5/N4 which have no tiers);
// `audioFile` / `exampleAudioFile` are filenames in the source repo's
// deck-source/medias/ folder, fetched lazily by the client. Study
// partitions, the daily quota and progress are all per book: switching
// books never touches another book's progress.
//
// `progress` holds one spaced-repetition row per word: its partition state,
// the interval stage on the memory curve, when it is next due, and lifetime
// grade counts. Words start `queued`; enough unlock into 单词初记 each day to reach
// the configured daily goal (`unlockedDay` records the unlock day). `study_days`
// accumulates per-day study seconds and review counts for the home stats
// and activity grid.

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const words = sqliteTable("words", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Vocabulary book (JLPT level) this word belongs to.
  book: text("book", { enum: ["N5", "N4", "N3", "N2", "N1"] }).notNull().default("N3"),
  // Order within its book （高频 first, then frequency rank).
  sortOrder: integer("sort_order").notNull(),
  kanji: text("kanji").notNull(),
  kana: text("kana").notNull(),
  romaji: text("romaji").notNull(),
  accent: text("accent"),
  pos: text("pos").notNull(),
  meaningZh: text("meaning_zh").notNull(),
  exampleJa: text("example_ja").notNull(),
  exampleZh: text("example_zh").notNull(),
  freq: text("freq"),
  audioFile: text("audio_file"),
  exampleAudioFile: text("example_audio_file"),
});

export const progress = sqliteTable("progress", {
  wordId: integer("word_id").primaryKey(),
  // queued = not yet unlocked, new = 单词初记, learning = 强化复习,
  // review = 轻松回顾, mastered = 完全记得
  state: text("state", { enum: ["queued", "new", "learning", "review", "mastered"] })
    .notNull()
    .default("queued"),
  stage: integer("stage").notNull().default(0),
  dueAt: integer("due_at", { mode: "timestamp_ms" }),
  lastReviewedAt: integer("last_reviewed_at", { mode: "timestamp_ms" }),
  knownCount: integer("known_count").notNull().default(0),
  unknownCount: integer("unknown_count").notNull().default(0),
  fuzzyCount: integer("fuzzy_count").notNull().default(0),
  // Local day ("YYYY-MM-DD") the word unlocked into 单词初记.
  unlockedDay: text("unlocked_day"),
  // Local day this word first counted toward the daily quota of
  // genuinely new words (graded 不认识/模糊/认识 while in 单词初记).
  quotaDay: text("quota_day"),
  // Local day this word was skipped as already known （完全记得 while in
  // 单词初记); it does not count toward the quota and a replacement unlocks.
  skippedDay: text("skipped_day"),
});

// Singleton row (id = 1) with the user's study settings, persisted
// server-side. Absent row means the defaults: 20 new words a day, a
// 5-second reveal countdown (0 = countdown off, tap to flip only), the
// light appearance, and the N3 book.
export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  dailyGoal: integer("daily_goal").notNull().default(20),
  countdownSeconds: integer("countdown_seconds").notNull().default(5),
  // Unified colour scheme for page and cards: light （浅色） or dark （深色）.
  appearance: text("appearance", { enum: ["light", "dark"] }).notNull().default("light"),
  // Vocabulary book currently being studied.
  currentBook: text("current_book", { enum: ["N5", "N4", "N3", "N2", "N1"] })
    .notNull()
    .default("N3"),
});

export const studyDays = sqliteTable("study_days", {
  // Local calendar day, "YYYY-MM-DD" in the viewer's timezone (client-supplied).
  day: text("day").primaryKey(),
  seconds: real("seconds").notNull().default(0),
  reviews: integer("reviews").notNull().default(0),
  wordsSeen: integer("words_seen").notNull().default(0),
});
