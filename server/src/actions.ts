// Actions for Tango 单词卡: the egg rolls JLPT 一万词 deck as five
// vocabulary books (N5 807 / N4 757 / N3 1818 / N2 3214 / N1 4058
// words; N2/N3/N1 split 高频/中频/低频）, per-word spaced-repetition
// progress, and per-day study stats. Partitions, the daily quota and
// progress are per book — switching books （换词书） never touches
// another book's progress, and each book imports lazily on first
// selection (N3 first, preserving its original word ids).
//
// Memory curve (per the user's spec):
//   不认识 (unknown)  -> back into the same session a few cards later, due again tomorrow
//   模糊   (fuzzy)    -> 强化复习, due in about 1 day
//   认识   (known)    -> 3 days, then 7, 14, 30 days as the stage climbs
//   完全记得 (mastered) -> moved to the 完全记得 partition, never scheduled again
//
// Daily quota: the configured number of genuinely new words per day
// (settings.dailyGoal, default 20). Grading a 单词初记 word
// 不认识/模糊/认识 counts toward today's quota (`quotaDay`); grading it
// 完全记得 means it was already known, so it does not count (`skippedDay`)
// and a replacement word unlocks immediately, keeping enough pending
// 单词初记 words to reach the goal. Raising the goal mid-day unlocks more
// words today; lowering it below today's count simply completes today.
//
// Partitions derive from progress state:
//   queued   -> not yet unlocked (topped up so today's quota is reachable)
//   new      -> 单词初记 (today's unlocked batch)
//   learning -> 强化复习 (failed / short-interval words)
//   review   -> 轻松回顾 (words on the longer part of the curve)
//   mastered -> 完全记得

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { N3_WORDS } from "./n3words";
import { N1_WORDS, N2_WORDS, N4_WORDS, N5_WORDS, type BookWordTuple } from "./jlptbooks";

const BOOKS = ["N5", "N4", "N3", "N2", "N1"] as const;
type Book = (typeof BOOKS)[number];
const bookSchema = z.enum(BOOKS);
const CATALOG: Record<Book, readonly BookWordTuple[]> = {
  N5: N5_WORDS,
  N4: N4_WORDS,
  N3: N3_WORDS,
  N2: N2_WORDS,
  N1: N1_WORDS,
};

const DAY_MS = 86_400_000;
const KNOWN_INTERVAL_DAYS = [3, 7, 14, 30];
const DEFAULT_DAILY_GOAL = 20;
const DEFAULT_COUNTDOWN_SECONDS = 5;

const stateSchema = z.enum(["queued", "new", "learning", "review", "mastered"]);

const wordSchema = z.object({
  id: z.number(),
  book: bookSchema,
  kanji: z.string(),
  kana: z.string(),
  romaji: z.string(),
  accent: z.string().nullable(),
  pos: z.string(),
  meaningZh: z.string(),
  exampleJa: z.string(),
  exampleZh: z.string(),
  freq: z.string().nullable(),
  audioFile: z.string().nullable(),
  exampleAudioFile: z.string().nullable(),
  state: stateSchema,
  stage: z.number(),
  dueAt: z.string().nullable(),
  knownCount: z.number(),
  unknownCount: z.number(),
  fuzzyCount: z.number(),
});

const settingsSchema = z.object({
  dailyGoal: z.number(),
  // Reveal countdown in seconds; 0 means off (tap to flip only).
  countdownSeconds: z.number(),
  // Unified light/dark colour scheme for the page and the cards.
  appearance: z.enum(["light", "dark"]),
  // Vocabulary book currently being studied.
  currentBook: bookSchema,
});

const overviewResponse = z.object({
  settings: settingsSchema,
  // Every vocabulary book for the 换词书 picker: catalog size plus how
  // many of its words have been gone through / mastered so far (0 for a
  // book not imported yet).
  books: z.array(
    z.object({
      book: bookSchema,
      total: z.number(),
      learned: z.number(),
      mastered: z.number(),
    }),
  ),
  // The following counts and partitions are for the current book only.
  total: z.number(),
  remaining: z.number(),
  queuedCount: z.number(),
  learnedCount: z.number(),
  masteredCount: z.number(),
  progressPct: z.number(),
  partitions: z.object({
    new: z.array(wordSchema),
    learning: z.array(wordSchema),
    review: z.array(wordSchema),
    mastered: z.array(wordSchema),
  }),
  today: z.object({
    day: z.string(),
    seconds: z.number(),
    reviews: z.number(),
    wordsSeen: z.number(),
    goal: z.number(),
    // Words that counted toward today's quota of genuinely new words.
    newLearned: z.number(),
    // Already-known words skipped today via 完全记得 (replacements drawn).
    skippedKnown: z.number(),
  }),
  activity: z.array(z.object({ day: z.string(), reviews: z.number() })),
});

const gradeResponse = z.object({
  wordId: z.number(),
  state: stateSchema,
  stage: z.number(),
  dueAt: z.string().nullable(),
  // Replacement word unlocked when an already-known 单词初记 word was
  // skipped via 完全记得; null otherwise (or when the queue is exhausted).
  replacement: wordSchema.nullable(),
  newLearned: z.number(),
  skippedKnown: z.number(),
});

const settingsResponse = z.object({ settings: settingsSchema });

const importResponse = z.object({
  total: z.number(),
  imported: z.boolean(),
  matched: z.number(),
  withAudio: z.number(),
});

type Overview = z.infer<typeof overviewResponse>;

export const Actions = {
  getOverview: defineAction({
    description:
      "Returns the whole study state for the current vocabulary book: unlocked words grouped by partition (单词初记/强化复习/轻松回顾/完全记得), queued/learned counts, today's stats including progress toward the configured daily new-word goal, the saved settings (daily goal, reveal countdown, appearance, current book), every book's size and progress for the 换词书 picker, and the recent activity grid. Tops up 单词初记 first so today's quota of genuinely new words is reachable.",
    request: z.object({
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: overviewResponse,
    handler: async (ctx, args): Promise<Overview> => {
      await ensureImported(ctx, args.today);
      await classifyLegacyToday(ctx, args.today);
      const settings = await getSettings(ctx);
      await ensureBookImported(ctx, settings.currentBook);
      await topUpNewWords(ctx, args.today, settings.currentBook);
      const db = ctx.db<typeof schema>();
      const wordRows = await db.select().from(schema.words).orderBy(asc(schema.words.sortOrder));
      const progressRows = await db.select().from(schema.progress);
      const dayRows = await db.select().from(schema.studyDays);
      const progressByWord = new Map(progressRows.map((p) => [p.wordId, p]));

      // Per-book progress for the picker; partitions and counts below
      // cover the current book only.
      const books = BOOKS.map((book) => {
        let learned = 0;
        let mastered = 0;
        for (const w of wordRows) {
          if (w.book !== book) continue;
          const state = progressByWord.get(w.id)?.state ?? "queued";
          if (state === "learning" || state === "review" || state === "mastered") learned += 1;
          if (state === "mastered") mastered += 1;
        }
        return { book, total: CATALOG[book].length, learned, mastered };
      });

      const partitions: Overview["partitions"] = { new: [], learning: [], review: [], mastered: [] };
      let queuedCount = 0;
      let total = 0;
      for (const w of wordRows) {
        if (w.book !== settings.currentBook) continue;
        total += 1;
        const p = progressByWord.get(w.id);
        const state = p?.state ?? "queued";
        if (state === "queued") {
          queuedCount += 1;
          continue;
        }
        partitions[state].push({
          id: w.id,
          book: w.book,
          kanji: w.kanji,
          kana: w.kana,
          romaji: w.romaji,
          accent: w.accent,
          pos: w.pos,
          meaningZh: w.meaningZh,
          exampleJa: w.exampleJa,
          exampleZh: w.exampleZh,
          freq: w.freq,
          audioFile: w.audioFile,
          exampleAudioFile: w.exampleAudioFile,
          state,
          stage: p?.stage ?? 0,
          dueAt: p?.dueAt ? p.dueAt.toISOString() : null,
          knownCount: p?.knownCount ?? 0,
          unknownCount: p?.unknownCount ?? 0,
          fuzzyCount: p?.fuzzyCount ?? 0,
        });
      }

      const masteredCount = partitions.mastered.length;
      const learnedCount =
        partitions.learning.length + partitions.review.length + masteredCount;
      const todayRow = dayRows.find((d) => d.day === args.today);
      // Activity grid: the last 35 days ending today, oldest first.
      const activity: Overview["activity"] = [];
      const todayDate = new Date(`${args.today}T00:00:00`);
      const reviewsByDay = new Map(dayRows.map((d) => [d.day, d.reviews]));
      for (let i = 34; i >= 0; i--) {
        const d = new Date(todayDate.getTime() - i * DAY_MS);
        const key = toDayKey(d);
        activity.push({ day: key, reviews: reviewsByDay.get(key) ?? 0 });
      }

      const counted = await countedToday(ctx, args.today, settings.currentBook);
      return {
        settings,
        books,
        total,
        remaining: total - masteredCount,
        queuedCount,
        learnedCount,
        masteredCount,
        progressPct: total ? Math.round((masteredCount / total) * 1000) / 10 : 0,
        partitions,
        today: {
          day: args.today,
          seconds: todayRow?.seconds ?? 0,
          reviews: todayRow?.reviews ?? 0,
          wordsSeen: todayRow?.wordsSeen ?? 0,
          goal: settings.dailyGoal,
          newLearned: counted.newLearned,
          skippedKnown: counted.skippedKnown,
        },
        activity,
      };
    },
  }),

  importN3Deck: defineAction({
    description:
      "Imports the egg rolls JLPT N3 word list (1818 words) once, replacing the starter sample words and preserving study progress for words that match by kanji and kana.",
    request: z.object({
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: importResponse,
    handler: async (ctx, args): Promise<z.infer<typeof importResponse>> => {
      const result = await ensureImported(ctx, args.today);
      await classifyLegacyToday(ctx, args.today);
      const settings = await getSettings(ctx);
      await ensureBookImported(ctx, settings.currentBook);
      await topUpNewWords(ctx, args.today, settings.currentBook);
      ctx.invalidateQueries();
      return result;
    },
  }),

  selectBook: defineAction({
    description:
      "Switches the vocabulary book being studied (JLPT N5/N4/N3/N2/N1), importing that book's words on first selection and unlocking today's new words in it; other books' progress is untouched.",
    request: z.object({
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      book: bookSchema,
    }),
    response: settingsResponse,
    handler: async (ctx, args): Promise<z.infer<typeof settingsResponse>> => {
      await ensureImported(ctx, args.today);
      await ensureBookImported(ctx, args.book);
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.settings)
        .values({
          id: 1,
          dailyGoal: DEFAULT_DAILY_GOAL,
          countdownSeconds: DEFAULT_COUNTDOWN_SECONDS,
          appearance: "light",
          currentBook: args.book,
        })
        .onConflictDoUpdate({
          target: schema.settings.id,
          set: { currentBook: args.book },
        });
      await topUpNewWords(ctx, args.today, args.book);
      ctx.invalidateQueries();
      return { settings: await getSettings(ctx) };
    },
  }),

  gradeWord: defineAction({
    description:
      "Grades one word （不认识/模糊/认识/完全记得） and reschedules it on the memory curve. Grading a 单词初记 word 完全记得 skips it as already known without counting toward today's daily new-word goal and immediately unlocks a replacement word, returned in the response.",
    request: z.object({
      wordId: z.number().int().positive(),
      grade: z.enum(["unknown", "fuzzy", "known", "mastered"]),
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      firstToday: z.boolean().default(false),
    }),
    response: gradeResponse,
    handler: async (ctx, args): Promise<z.infer<typeof gradeResponse>> => {
      await ensureImported(ctx, args.today);
      const db = ctx.db<typeof schema>();
      const [wordRow] = await db
        .select({ book: schema.words.book })
        .from(schema.words)
        .where(eq(schema.words.id, args.wordId));
      const book: Book = wordRow?.book ?? "N3";
      const [existing] = await db
        .select()
        .from(schema.progress)
        .where(eq(schema.progress.wordId, args.wordId));
      const now = new Date();
      const prev = existing ?? {
        wordId: args.wordId,
        state: "new" as const,
        stage: 0,
        dueAt: null,
        lastReviewedAt: null,
        knownCount: 0,
        unknownCount: 0,
        fuzzyCount: 0,
        unlockedDay: args.today,
        quotaDay: null,
        skippedDay: null,
      };

      let state: typeof prev.state = prev.state === "queued" ? "new" : prev.state;
      let stage = prev.stage;
      let dueAt: Date | null = prev.dueAt;
      let knownCount = prev.knownCount;
      let unknownCount = prev.unknownCount;
      let fuzzyCount = prev.fuzzyCount;

      if (args.grade === "mastered") {
        state = "mastered";
        dueAt = null;
        knownCount += 1;
      } else if (args.grade === "unknown") {
        state = "learning";
        stage = 0;
        dueAt = new Date(now.getTime() + DAY_MS);
        unknownCount += 1;
      } else if (args.grade === "fuzzy") {
        state = "learning";
        stage = Math.max(0, prev.stage - 1);
        dueAt = new Date(now.getTime() + DAY_MS);
        fuzzyCount += 1;
      } else {
        // known
        knownCount += 1;
        if (prev.state === "new" || prev.state === "queued" || prev.state === "learning") {
          state = "review";
          stage = 1;
          dueAt = new Date(now.getTime() + (KNOWN_INTERVAL_DAYS[0] ?? 3) * DAY_MS);
        } else {
          state = "review";
          stage = Math.min(prev.stage + 1, KNOWN_INTERVAL_DAYS.length);
          const days = KNOWN_INTERVAL_DAYS[Math.min(stage, KNOWN_INTERVAL_DAYS.length) - 1] ?? 30;
          dueAt = new Date(now.getTime() + days * DAY_MS);
        }
      }

      // Quota bookkeeping only applies while the word is still in 单词初记:
      // 不认识/模糊/认识 means it was genuinely new today and counts toward
      // the goal; 完全记得 means it was already known, so it is skipped and a
      // replacement unlocks below. A word already counted (e.g. graded
      // 不认识 earlier today, then 完全记得 in 强化复习） keeps its quota day.
      const isNewWord = prev.state === "new" || prev.state === "queued";
      let quotaDay = prev.quotaDay;
      let skippedDay = prev.skippedDay;
      if (isNewWord && !quotaDay) {
        if (args.grade === "mastered") skippedDay = args.today;
        else quotaDay = args.today;
      }

      const statements: BatchItem<"sqlite">[] = [
        db
          .insert(schema.progress)
          .values({
            wordId: args.wordId,
            state,
            stage,
            dueAt,
            lastReviewedAt: now,
            knownCount,
            unknownCount,
            fuzzyCount,
            unlockedDay: prev.unlockedDay ?? args.today,
            quotaDay,
            skippedDay,
          })
          .onConflictDoUpdate({
            target: schema.progress.wordId,
            set: {
              state,
              stage,
              dueAt,
              lastReviewedAt: now,
              knownCount,
              unknownCount,
              fuzzyCount,
              quotaDay,
              skippedDay,
            },
          }),
        db
          .insert(schema.studyDays)
          .values({ day: args.today, seconds: 0, reviews: 1, wordsSeen: args.firstToday ? 1 : 0 })
          .onConflictDoUpdate({
            target: schema.studyDays.day,
            set: {
              reviews: sql`${schema.studyDays.reviews} + 1`,
              wordsSeen: sql`${schema.studyDays.wordsSeen} + ${args.firstToday ? 1 : 0}`,
            },
          }),
      ];
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);

      // Skipping an already-known new word draws a replacement right away
      // so the session can continue until the daily goal is met.
      let replacement: z.infer<typeof wordSchema> | null = null;
      if (isNewWord && args.grade === "mastered" && !prev.quotaDay) {
        const unlocked = await topUpNewWords(ctx, args.today, book);
        replacement = unlocked[0] ?? null;
      }
      const counted = await countedToday(ctx, args.today, book);
      ctx.invalidateQueries();
      return {
        wordId: args.wordId,
        state,
        stage,
        dueAt: dueAt ? dueAt.toISOString() : null,
        replacement,
        newLearned: counted.newLearned,
        skippedKnown: counted.skippedKnown,
      };
    },
  }),

  updateSettings: defineAction({
    description:
      "Saves the study settings (daily new-word goal, reveal countdown seconds with 0 = off, and light/dark appearance) server-side and applies them today: raising the goal unlocks more new words right away, lowering it below today's studied count leaves studied words untouched and completes today.",
    request: z.object({
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      dailyGoal: z.union([
        z.literal(5),
        z.literal(10),
        z.literal(15),
        z.literal(20),
        z.literal(30),
        z.literal(40),
        z.literal(50),
      ]),
      countdownSeconds: z.union([
        z.literal(0),
        z.literal(3),
        z.literal(5),
        z.literal(8),
        z.literal(10),
      ]),
      appearance: z.enum(["light", "dark"]),
    }),
    response: settingsResponse,
    handler: async (ctx, args): Promise<z.infer<typeof settingsResponse>> => {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.settings)
        .values({
          id: 1,
          dailyGoal: args.dailyGoal,
          countdownSeconds: args.countdownSeconds,
          appearance: args.appearance,
        })
        .onConflictDoUpdate({
          target: schema.settings.id,
          set: {
            dailyGoal: args.dailyGoal,
            countdownSeconds: args.countdownSeconds,
            appearance: args.appearance,
          },
        });
      await ensureImported(ctx, args.today);
      const { currentBook } = await getSettings(ctx);
      await ensureBookImported(ctx, currentBook);
      await trimPendingToGoal(ctx, args.today, args.dailyGoal, currentBook);
      await topUpNewWords(ctx, args.today, currentBook);
      ctx.invalidateQueries();
      return { settings: await getSettings(ctx) };
    },
  }),

  recordStudy: defineAction({
    description: "Adds elapsed study seconds to today's total on the home screen.",
    request: z.object({
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      seconds: z.number().min(0).max(3600),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.studyDays)
        .values({ day: args.today, seconds: args.seconds, reviews: 0, wordsSeen: 0 })
        .onConflictDoUpdate({
          target: schema.studyDays.day,
          set: { seconds: sql`${schema.studyDays.seconds} + ${args.seconds}` },
        });
      return { ok: true as const };
    },
  }),
} satisfies ActionsModule;

// Import the N3 catalog exactly once. The presence of a frequency tier marks
// an imported catalog; the old 20 starter words have none. Study progress
// for words matching the starter set by kanji+kana is carried over, and
// study-day history is never touched.
async function ensureImported(
  ctx: Ctx,
  today: string,
): Promise<z.infer<typeof importResponse>> {
  const db = ctx.db<typeof schema>();
  const withAudio = N3_WORDS.filter((w) => w[9]).length;
  const [already] = await db
    .select({ id: schema.words.id })
    .from(schema.words)
    .where(isNotNull(schema.words.freq))
    .limit(1);
  if (already) {
    const countRows = await db
      .select({ id: schema.words.id })
      .from(schema.words)
      .where(eq(schema.words.book, "N3"));
    return { total: countRows.length, imported: false, matched: 0, withAudio };
  }

  const oldWords = await db.select().from(schema.words);
  const oldProgress = await db.select().from(schema.progress);
  const oldProgressByWord = new Map(oldProgress.map((p) => [p.wordId, p]));
  const preserved = new Map<string, (typeof oldProgress)[number]>();
  for (const w of oldWords) {
    const p = oldProgressByWord.get(w.id);
    if (p) preserved.set(`${w.kanji}|${w.kana}`, p);
  }

  let matched = 0;
  const wordRows = N3_WORDS.map((w, i) => ({
    id: i + 1,
    book: "N3" as const,
    sortOrder: i + 1,
    kanji: w[0],
    kana: w[1],
    romaji: w[2],
    accent: w[3],
    pos: w[4],
    meaningZh: w[5],
    exampleJa: w[6],
    exampleZh: w[7],
    freq: w[8],
    audioFile: w[9],
    exampleAudioFile: w[10],
  }));
  const progressRows = N3_WORDS.map((w, i) => {
    const old = preserved.get(`${w[0]}|${w[1]}`);
    if (!old) return { wordId: i + 1 };
    matched += 1;
    return {
      wordId: i + 1,
      state: old.state,
      stage: old.stage,
      dueAt: old.dueAt,
      lastReviewedAt: old.lastReviewedAt,
      knownCount: old.knownCount,
      unknownCount: old.unknownCount,
      fuzzyCount: old.fuzzyCount,
      // A matched word still in 单词初记 counts toward today's batch;
      // already-learned matches were not unlocked today.
      unlockedDay: old.state === "new" ? today : null,
    };
  });

  const statements: BatchItem<"sqlite">[] = [
    db.delete(schema.progress),
    db.delete(schema.words),
  ];
  for (let i = 0; i < wordRows.length; i += 100) {
    statements.push(db.insert(schema.words).values(wordRows.slice(i, i + 100)));
  }
  for (let i = 0; i < progressRows.length; i += 100) {
    statements.push(db.insert(schema.progress).values(progressRows.slice(i, i + 100)));
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return { total: wordRows.length, imported: true, matched, withAudio };
}

// One-time classification for words graded before the quota existed
// (quotaDay/skippedDay both null). Today's batch: 不认识/模糊 (learning)
// and 认识 (review) counted as genuinely new, 完全记得 (mastered) was
// skipped as already known. Retroactive remedy: if today's whole batch
// was already graded 认识/完全记得 with nothing pending or failed — the
// user knew them all and learned no new words — those 认识 count as
// skipped too, so topUpNewWords unlocks a fresh batch for today. Rows
// graded after the quota shipped always carry quotaDay/skippedDay, so
// this never reclassifies them.
async function classifyLegacyToday(ctx: Ctx, today: string) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.progress);
  const todays = rows.filter((p) => p.unlockedDay === today);
  const legacy = todays.filter((p) => !p.quotaDay && !p.skippedDay);
  if (legacy.length === 0) return;
  const anyQuota = rows.some((p) => p.quotaDay === today);
  const allKnown =
    !anyQuota &&
    todays.length > 0 &&
    todays.every((p) => p.state === "review" || p.state === "mastered");
  const quotaIds = legacy
    .filter((p) => p.state === "learning" || (p.state === "review" && !allKnown))
    .map((p) => p.wordId);
  const skippedIds = legacy
    .filter((p) => p.state === "mastered" || (p.state === "review" && allKnown))
    .map((p) => p.wordId);
  if (quotaIds.length > 0) {
    await db
      .update(schema.progress)
      .set({ quotaDay: today })
      .where(inArray(schema.progress.wordId, quotaIds));
  }
  if (skippedIds.length > 0) {
    await db
      .update(schema.progress)
      .set({ skippedDay: today })
      .where(inArray(schema.progress.wordId, skippedIds));
  }
}

// Import one vocabulary book's catalog exactly once, the first time it
// is selected (N3 goes through ensureImported above, which preserves
// the starter-word progress). Words get fresh ids after whatever is
// already imported, so existing books' ids and progress never move.
async function ensureBookImported(ctx: Ctx, book: Book) {
  if (book === "N3") return;
  const db = ctx.db<typeof schema>();
  const [already] = await db
    .select({ id: schema.words.id })
    .from(schema.words)
    .where(eq(schema.words.book, book))
    .limit(1);
  if (already) return;
  const wordRows = CATALOG[book].map((w, i) => ({
    book,
    sortOrder: i + 1,
    kanji: w[0],
    kana: w[1],
    romaji: w[2],
    accent: w[3],
    pos: w[4],
    meaningZh: w[5],
    exampleJa: w[6],
    exampleZh: w[7],
    freq: w[8],
    audioFile: w[9],
    exampleAudioFile: w[10],
  }));
  const wordStatements: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < wordRows.length; i += 100) {
    wordStatements.push(db.insert(schema.words).values(wordRows.slice(i, i + 100)));
  }
  const [firstWord, ...restWords] = wordStatements;
  if (firstWord) await db.batch([firstWord, ...restWords]);
  const inserted = await db
    .select({ id: schema.words.id })
    .from(schema.words)
    .where(eq(schema.words.book, book))
    .orderBy(asc(schema.words.sortOrder));
  const progressStatements: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < inserted.length; i += 100) {
    progressStatements.push(
      db
        .insert(schema.progress)
        .values(inserted.slice(i, i + 100).map((r) => ({ wordId: r.id })))
        .onConflictDoNothing(),
    );
  }
  const [firstProgress, ...restProgress] = progressStatements;
  if (firstProgress) await db.batch([firstProgress, ...restProgress]);
}

// Today's quota bookkeeping for one book: genuinely new words counted
// toward the daily goal, and already-known words skipped.
async function countedToday(
  ctx: Ctx,
  today: string,
  book: Book,
): Promise<{ newLearned: number; skippedKnown: number }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ quotaDay: schema.progress.quotaDay, skippedDay: schema.progress.skippedDay })
    .from(schema.words)
    .innerJoin(schema.progress, eq(schema.progress.wordId, schema.words.id))
    .where(eq(schema.words.book, book));
  return {
    newLearned: rows.filter((r) => r.quotaDay === today).length,
    skippedKnown: rows.filter((r) => r.skippedDay === today).length,
  };
}

// When the goal is lowered, ungraded pending 单词初记 words beyond what
// today still needs go back to the queue (they unlock again in order on a
// later day, or immediately if the goal is raised again). Words already
// studied today are never touched; if they already meet the new goal,
// today simply counts as complete.
async function trimPendingToGoal(ctx: Ctx, today: string, dailyGoal: number, book: Book) {
  const db = ctx.db<typeof schema>();
  const { newLearned } = await countedToday(ctx, today, book);
  const keep = Math.max(0, dailyGoal - newLearned);
  const pending = await db
    .select()
    .from(schema.words)
    .innerJoin(schema.progress, eq(schema.progress.wordId, schema.words.id))
    .where(and(eq(schema.progress.state, "new"), eq(schema.words.book, book)))
    .orderBy(asc(schema.words.sortOrder));
  const excess = pending.slice(keep).map((r) => r.words.id);
  if (excess.length === 0) return;
  await db
    .update(schema.progress)
    .set({ state: "queued", unlockedDay: null })
    .where(inArray(schema.progress.wordId, excess));
}

async function getSettings(ctx: Ctx): Promise<z.infer<typeof settingsSchema>> {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.id, 1));
  return {
    dailyGoal: row?.dailyGoal ?? DEFAULT_DAILY_GOAL,
    countdownSeconds: row?.countdownSeconds ?? DEFAULT_COUNTDOWN_SECONDS,
    appearance: row?.appearance ?? "light",
    currentBook: row?.currentBook ?? "N3",
  };
}

// Keep enough pending 单词初记 words that today's quota of genuinely new
// words (the configured daily goal) is reachable: need = goal - counted today
// - still pending. Unlocks that many queued words in catalog order
// （高频 first) and returns them as full word objects. This covers the
// morning unlock, replacements for skipped already-known words, and the
// retroactive fresh batch. Ungraded leftovers from earlier days stay
// pending and count toward today's quota when graded.
async function topUpNewWords(
  ctx: Ctx,
  today: string,
  book: Book,
): Promise<z.infer<typeof wordSchema>[]> {
  const db = ctx.db<typeof schema>();
  const { newLearned } = await countedToday(ctx, today, book);
  const pendingRows = await db
    .select({ id: schema.words.id })
    .from(schema.words)
    .innerJoin(schema.progress, eq(schema.progress.wordId, schema.words.id))
    .where(and(eq(schema.progress.state, "new"), eq(schema.words.book, book)));
  const { dailyGoal } = await getSettings(ctx);
  const need = dailyGoal - newLearned - pendingRows.length;
  if (need <= 0) return [];
  const queued = await db
    .select()
    .from(schema.words)
    .innerJoin(schema.progress, eq(schema.progress.wordId, schema.words.id))
    .where(and(eq(schema.progress.state, "queued"), eq(schema.words.book, book)))
    .orderBy(asc(schema.words.sortOrder))
    .limit(need);
  if (queued.length === 0) return [];
  await db
    .update(schema.progress)
    .set({ state: "new", unlockedDay: today })
    .where(
      inArray(
        schema.progress.wordId,
        queued.map((q) => q.words.id),
      ),
    );
  return queued.map(({ words: w, progress: p }) => ({
    id: w.id,
    book: w.book,
    kanji: w.kanji,
    kana: w.kana,
    romaji: w.romaji,
    accent: w.accent,
    pos: w.pos,
    meaningZh: w.meaningZh,
    exampleJa: w.exampleJa,
    exampleZh: w.exampleZh,
    freq: w.freq,
    audioFile: w.audioFile,
    exampleAudioFile: w.exampleAudioFile,
    state: "new" as const,
    stage: p.stage,
    dueAt: null,
    knownCount: p.knownCount,
    unknownCount: p.unknownCount,
    fuzzyCount: p.fuzzyCount,
  }));
}

function toDayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
