// Standalone local implementation of the Tango action API.
//
// In the Muse version these were server actions (defineAction + ctx.db
// over SQLite). Here the exact same operations run in the browser:
// the word catalogs are bundled (lazily, per book) and all user state
// — progress, settings, study days — persists in localStorage, which
// stays the offline cache / source of truth on this device. When the
// user signs in (GitHub/Discord via Supabase, see src/sync.ts) the
// whole store additionally syncs to their Supabase `user_state` row;
// signed out (or with no Supabase env configured) everything works
// exactly as the purely local version did.
//
// Scheduling/quota semantics are ported 1:1 from server/src/actions.ts.

import type { Direction, UiLanguage } from "./i18n";
import {
  applyPinyinResult,
  isPinyinItemId,
  normalizePinyinProgress,
  type PinyinProgress,
} from "./pinyin";

export type JlptBook = "N5" | "N4" | "N3" | "N2" | "N1";
export type HskBook = "HSK1" | "HSK2" | "HSK3" | "HSK4" | "HSK5" | "HSK6";
/** JLPT books teach Japanese; HSK books teach Chinese (reverse). */
export type Book = JlptBook | HskBook;
const BOOKS: Book[] = [
  "N5", "N4", "N3", "N2", "N1",
  "HSK1", "HSK2", "HSK3", "HSK4", "HSK5", "HSK6",
];
export const bookDirection = (book: Book): Direction =>
  book.startsWith("HSK") ? "zh" : "ja";
// Sizes must match src/data/* catalogs; scripts/check-data.mjs verifies.
const BOOK_SIZES: Record<Book, number> = {
  N5: 807,
  N4: 757,
  N3: 1818,
  N2: 3214,
  N1: 4058,
  HSK1: 300,
  HSK2: 204,
  HSK3: 507,
  HSK4: 1015,
  HSK5: 1631,
  HSK6: 1809,
};
// Word ids are the 1-based position within their book (shown as No.<id>
// in the UI, as in the Muse version). Progress is keyed "BOOK:id".

type State = "queued" | "new" | "learning" | "review" | "mastered";
type Grade = "unknown" | "fuzzy" | "known" | "mastered";

export interface Word {
  id: number;
  book: Book;
  /** Language being learned in this word's book. */
  direction: Direction;
  /** Headword in the target language (kanji form / hanzi). */
  headword: string;
  /** Reading shown on the card front (kana / pinyin with tone marks). */
  reading: string;
  /** Latin transcription (romaji / toneless pinyin). */
  romanization: string;
  /** Meaning in the learner's language (Chinese for JLPT, Japanese for HSK). */
  meaning: string;
  /** Example sentence in the target language (may be empty). */
  example: string;
  /** Example translation (may be empty). */
  exampleMeaning: string;
  // Legacy JLPT-shaped aliases, kept so existing views keep working;
  // for HSK words they mirror headword/reading/romanization/meaning.
  kanji: string;
  kana: string;
  romaji: string;
  accent: string | null;
  pos: string;
  meaningZh: string;
  exampleJa: string;
  exampleZh: string;
  freq: string | null;
  audioFile: string | null;
  exampleAudioFile: string | null;
  state: State;
  stage: number;
  dueAt: string | null;
  knownCount: number;
  unknownCount: number;
  fuzzyCount: number;
  /** Starred by the user （收藏）; persisted per book+id in the store. */
  favourite: boolean;
}

/**
 * Which elements the study card FRONT shows, per learning direction.
 * The flipped back always shows everything. `pronunciation` is the
 * speaker button on the front; auto-play after flipping is unchanged.
 * At least one text element per direction always stays on (enforced
 * in normalizeCardFront and in the settings UI).
 */
export interface CardFrontDisplay {
  ja: { kana: boolean; romaji: boolean; pronunciation: boolean };
  zh: { hanzi: boolean; pinyin: boolean; pronunciation: boolean };
}

export const defaultCardFront = (): CardFrontDisplay => ({
  ja: { kana: true, romaji: true, pronunciation: true },
  zh: { hanzi: true, pinyin: true, pronunciation: true },
});

/** Coerce untrusted card-front settings; defaults all-on. */
export function normalizeCardFront(raw: unknown): CardFrontDisplay {
  const out = defaultCardFront();
  if (!raw || typeof raw !== "object") return out;
  const parsed = raw as Partial<Record<keyof CardFrontDisplay, unknown>>;
  const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  if (parsed.ja && typeof parsed.ja === "object") {
    const ja = parsed.ja as Partial<CardFrontDisplay["ja"]>;
    out.ja = {
      kana: bool(ja.kana, true),
      romaji: bool(ja.romaji, true),
      pronunciation: bool(ja.pronunciation, true),
    };
    if (!out.ja.kana && !out.ja.romaji) out.ja.kana = true;
  }
  if (parsed.zh && typeof parsed.zh === "object") {
    const zh = parsed.zh as Partial<CardFrontDisplay["zh"]>;
    out.zh = {
      hanzi: bool(zh.hanzi, true),
      pinyin: bool(zh.pinyin, true),
      pronunciation: bool(zh.pronunciation, true),
    };
    if (!out.zh.hanzi && !out.zh.pinyin) out.zh.hanzi = true;
  }
  return out;
}

export interface Settings {
  dailyGoal: number;
  countdownSeconds: number;
  appearance: "light" | "dark";
  currentBook: Book;
  /** UI language; synced with the rest of the store. */
  language: UiLanguage;
  /** Card-front display choices; synced with the rest of the store. */
  cardFront: CardFrontDisplay;
  /** Cards graded per day goal (stats ring); separate from new-words goal. */
  cardsGoal: number;
  /** UI chime sounds on grading / correct spelling. */
  sounds: boolean;
  /** Colour HSK hanzi by tone (off = plain, recall tones yourself). */
  toneColours: boolean;
}

export interface Overview {
  settings: Settings;
  books: { book: Book; direction: Direction; total: number; learned: number; mastered: number }[];
  total: number;
  remaining: number;
  queuedCount: number;
  learnedCount: number;
  masteredCount: number;
  progressPct: number;
  partitions: Record<"new" | "learning" | "review" | "mastered", Word[]>;
  /** Favourite word keys ("BOOK:id"), in the order they were starred. */
  favourites: string[];
  /** Pinyin chart mastery per tile id (HSK direction). */
  pinyin: PinyinProgress;
  today: {
    day: string;
    seconds: number;
    reviews: number;
    wordsSeen: number;
    goal: number;
    newLearned: number;
    skippedKnown: number;
  };
  activity: { day: string; reviews: number }[];
  stats: {
    streak: number;
    totalLearned: number;
    totalMastered: number;
    cardsToday: number;
    cardsGoal: number;
    wordOfDay: Word | null;
  };
}

interface Progress {
  book: Book;
  state: State;
  stage: number;
  dueAt: string | null;
  lastReviewedAt: string | null;
  knownCount: number;
  unknownCount: number;
  fuzzyCount: number;
  unlockedDay: string | null;
  quotaDay: string | null;
  skippedDay: string | null;
}

export interface Profile {
  nickname?: string;
  /** Preset avatar id chosen in the profile sheet (see App.tsx). */
  avatar?: string;
}

export interface Store {
  settings: Settings;
  /** Display profile, synced with the rest of the store. */
  profile?: Profile;
  progress: Record<string, Progress>;
  /** Favourite word keys ("BOOK:id"); absent in pre-favourites stores. */
  favourites?: string[];
  /** Pinyin practice counts per tile id; absent in older stores. */
  pinyin?: PinyinProgress;
  studyDays: Record<string, { seconds: number; reviews: number; wordsSeen: number }>;
  // ISO timestamp of the last real change to this store. Cloud sync
  // compares it against the Supabase row to decide which copy is
  // newer. Absent in stores saved before sync existed.
  savedAt?: string;
}

const STORE_KEY = "tango-standalone-v1";
const DAY_MS = 86_400_000;
const KNOWN_INTERVAL_DAYS = [3, 7, 14, 30];

export const emptyStore = (): Store => ({
  settings: {
    dailyGoal: 20,
    countdownSeconds: 5,
    appearance: "light",
    currentBook: "N3",
    language: "zh",
    cardFront: defaultCardFront(),
    cardsGoal: 30,
    sounds: true,
    toneColours: true,
  },
  progress: {},
  favourites: [],
  pinyin: {},
  studyDays: {},
});

/** Coerce untrusted favourites into valid, de-duplicated "BOOK:id" keys. */
export function normalizeFavourites(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || seen.has(entry)) continue;
    const [book, idText] = entry.split(":");
    const id = Number(idText);
    if (!BOOKS.includes(book as Book)) continue;
    if (!Number.isInteger(id) || id < 1 || id > BOOK_SIZES[book as Book]) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

/** Coerce untrusted JSON (localStorage or the cloud row) into a Store. */
export function normalizeStore(raw: unknown): Store | null {
  if (!raw || typeof raw !== "object") return null;
  const parsed = raw as Partial<Store>;
  if (
    !parsed.settings ||
    typeof parsed.settings !== "object" ||
    !parsed.progress ||
    typeof parsed.progress !== "object" ||
    !parsed.studyDays ||
    typeof parsed.studyDays !== "object"
  ) {
    return null;
  }
  const progress: Record<string, Progress> = {};
  for (const [key, value] of Object.entries(parsed.progress)) {
    if (value && typeof value === "object") progress[key] = value as Progress;
  }
  const studyDays: Store["studyDays"] = {};
  for (const [key, value] of Object.entries(parsed.studyDays)) {
    if (value && typeof value === "object") studyDays[key] = value;
  }
  const rawProfile = (parsed as Partial<Store>).profile;
  const profile: Profile = {};
  if (rawProfile && typeof rawProfile === "object") {
    if (typeof rawProfile.nickname === "string" && rawProfile.nickname.trim())
      profile.nickname = rawProfile.nickname.trim().slice(0, 24);
    if (typeof rawProfile.avatar === "string" && rawProfile.avatar)
      profile.avatar = rawProfile.avatar;
  }
  const mergedSettings = { ...emptyStore().settings, ...parsed.settings };
  if (!BOOKS.includes(mergedSettings.currentBook)) mergedSettings.currentBook = "N3";
  if (mergedSettings.language !== "ja" && mergedSettings.language !== "zh")
    mergedSettings.language = "zh";
  mergedSettings.cardFront = normalizeCardFront(parsed.settings.cardFront);
  if (![10, 20, 30, 50, 100].includes(mergedSettings.cardsGoal)) mergedSettings.cardsGoal = 30;
  if (typeof mergedSettings.sounds !== "boolean") mergedSettings.sounds = true;
  if (typeof mergedSettings.toneColours !== "boolean") mergedSettings.toneColours = true;
  return {
    settings: mergedSettings,
    ...(Object.keys(profile).length ? { profile } : {}),
    progress,
    favourites: normalizeFavourites(parsed.favourites),
    pinyin: normalizePinyinProgress(parsed.pinyin),
    studyDays,
    ...(typeof parsed.savedAt === "string" ? { savedAt: parsed.savedAt } : {}),
  };
}

function loadStore(): Store {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return emptyStore();
    return normalizeStore(JSON.parse(raw)) ?? emptyStore();
  } catch {
    return emptyStore();
  }
}

// --- Store persistence + change notification (used by cloud sync) ---

type StoreSaveListener = (store: Store) => void;
const storeSaveListeners = new Set<StoreSaveListener>();

/** Called after every real change to the local store. Returns unsubscribe. */
export function subscribeToStoreSaves(listener: StoreSaveListener): () => void {
  storeSaveListeners.add(listener);
  return () => storeSaveListeners.delete(listener);
}

export function getLocalStore(): Store {
  return loadStore();
}

/** Update nickname / preset avatar; saves + notifies so sync uploads it. */
export function updateStoreProfile(patch: Profile): Profile {
  const store = loadStore();
  const profile: Profile = { ...store.profile, ...patch };
  if (profile.nickname !== undefined) {
    profile.nickname = profile.nickname.trim().slice(0, 24);
    if (!profile.nickname) delete profile.nickname;
  }
  if (profile.avatar !== undefined && !profile.avatar) delete profile.avatar;
  store.profile = Object.keys(profile).length ? profile : undefined;
  saveStore(store);
  return profile;
}

/**
 * Replace the local store wholesale (cloud copy won). Does not notify
 * save listeners — the cloud already has this exact state.
 */
export function replaceLocalStore(store: Store, savedAt: string) {
  saveStore({ ...store, savedAt }, { savedAt, notify: false, force: true });
}

/**
 * Whether the store holds any actual study history, as opposed to a
 * fresh device that merely unlocked today's pending new words. Sync
 * uses this so an empty device can never overwrite real cloud
 * progress just because it was opened more recently.
 */
export function storeHasProgress(store: Store): boolean {
  // Favourites are user data too: a device that only starred words
  // must not be treated as empty and overwritten by the cloud copy.
  if ((store.favourites?.length ?? 0) > 0) return true;
  if (Object.keys(store.pinyin ?? {}).length > 0) return true;
  for (const p of Object.values(store.progress)) {
    if (p.state === "learning" || p.state === "review" || p.state === "mastered") return true;
    if (p.knownCount + p.unknownCount + p.fuzzyCount > 0) return true;
  }
  return Object.values(store.studyDays).some((d) => d.reviews > 0);
}

function saveStore(
  store: Store,
  opts: { savedAt?: string; notify?: boolean; force?: boolean } = {},
) {
  // Actions save unconditionally (getOverview tops up new words, then
  // saves even if nothing changed). Only a real change may bump
  // savedAt / trigger a cloud upload — otherwise merely opening the
  // app would make this device look "newer" than the cloud copy.
  if (!opts.force) {
    const before = loadStore();
    const strip = (s: Store) => JSON.stringify({ ...s, savedAt: undefined });
    if (strip(before) === strip(store) && before.savedAt) {
      store.savedAt = before.savedAt;
      return;
    }
  }
  store.savedAt = opts.savedAt ?? new Date().toISOString();
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {
    // Storage full/blocked: keep the session usable in memory.
  }
  if (opts.notify !== false) {
    for (const listener of storeSaveListeners) {
      try {
        listener(store);
      } catch {
        // A sync listener must never break a study action.
      }
    }
  }
}

// --- Catalog loading (lazy per book, code-split by the bundler) ---

type Tuple = readonly [
  string, string, string, string | null, string, string, string, string,
  string | null, string | null, string | null,
];
// HSK tuple: [hanzi, pinyin (tone marks), pinyin (toneless), partOfSpeech,
// meaningJa, exampleZh, exampleJa]. See src/data/hsk1.ts header. Example
// fields are empty for HSK 4-6 (meaning-only entries).
type HskTuple = readonly [string, string, string, string, string, string, string];

const catalogCache = new Map<Book, Promise<readonly (Tuple | HskTuple)[]>>();

function loadCatalog(book: Book): Promise<readonly (Tuple | HskTuple)[]> {
  let p = catalogCache.get(book);
  if (!p) {
    p = (async () => {
      if (bookDirection(book) === "zh") {
        // One lazy chunk per HSK level (src/data/hsk1.ts ... hsk6.ts).
        const loaders: Record<HskBook, () => Promise<readonly HskTuple[]>> = {
          HSK1: async () => (await import("./data/hsk1")).HSK1_WORDS,
          HSK2: async () => (await import("./data/hsk2")).HSK2_WORDS,
          HSK3: async () => (await import("./data/hsk3")).HSK3_WORDS,
          HSK4: async () => (await import("./data/hsk4")).HSK4_WORDS,
          HSK5: async () => (await import("./data/hsk5")).HSK5_WORDS,
          HSK6: async () => (await import("./data/hsk6")).HSK6_WORDS,
        };
        return loaders[book as HskBook]();
      }
      if (book === "N3") {
        const m = await import("./data/n3words");
        return m.N3_WORDS as readonly Tuple[];
      }
      const m = await import("./data/jlptbooks");
      const map = { N5: m.N5_WORDS, N4: m.N4_WORDS, N2: m.N2_WORDS, N1: m.N1_WORDS };
      return map[book as Exclude<JlptBook, "N3">] as readonly Tuple[];
    })();
    catalogCache.set(book, p);
  }
  return p;
}

function toWord(book: Book, index: number, t: Tuple | HskTuple, p?: Progress, favourite = false): Word {
  const base = {
    id: index + 1,
    book,
    state: p?.state ?? ("queued" as State),
    stage: p?.stage ?? 0,
    dueAt: p?.dueAt ?? null,
    knownCount: p?.knownCount ?? 0,
    unknownCount: p?.unknownCount ?? 0,
    fuzzyCount: p?.fuzzyCount ?? 0,
    favourite,
  };
  if (bookDirection(book) === "zh") {
    const h = t as HskTuple;
    return {
      ...base,
      direction: "zh",
      headword: h[0],
      reading: h[1],
      romanization: h[2],
      meaning: h[4],
      example: h[5],
      exampleMeaning: h[6],
      kanji: h[0],
      kana: h[1],
      romaji: h[2],
      accent: null,
      pos: h[3],
      meaningZh: h[4],
      exampleJa: h[5],
      exampleZh: h[6],
      freq: null,
      // Chinese recordings are resolved from headword/pinyin at play
      // time (src/cmnAudio.ts), not stored as a file name here.
      audioFile: null,
      exampleAudioFile: null,
    };
  }
  const j = t as Tuple;
  return {
    ...base,
    direction: "ja",
    headword: j[0],
    reading: j[1],
    romanization: j[2],
    meaning: j[5],
    example: j[6],
    exampleMeaning: j[7],
    kanji: j[0],
    kana: j[1],
    romaji: j[2],
    accent: j[3],
    pos: j[4],
    meaningZh: j[5],
    exampleJa: j[6],
    exampleZh: j[7],
    freq: j[8],
    audioFile: j[9],
    exampleAudioFile: j[10],
  };
}

const progressKey = (book: Book, wordId: number) => `${book}:${wordId}`;

function countedToday(store: Store, today: string, book: Book) {
  let newLearned = 0;
  let skippedKnown = 0;
  for (const p of Object.values(store.progress)) {
    if (p.book !== book) continue;
    if (p.quotaDay === today) newLearned += 1;
    if (p.skippedDay === today) skippedKnown += 1;
  }
  return { newLearned, skippedKnown };
}

async function topUpNewWords(store: Store, today: string, book: Book): Promise<Word[]> {
  const { newLearned } = countedToday(store, today, book);
  let pending = 0;
  for (const p of Object.values(store.progress)) {
    if (p.book === book && p.state === "new") pending += 1;
  }
  const need = store.settings.dailyGoal - newLearned - pending;
  if (need <= 0) return [];
  const catalog = await loadCatalog(book);
  const unlocked: Word[] = [];
  for (let i = 0; i < catalog.length && unlocked.length < need; i++) {
    const id = i + 1;
    const existing = store.progress[progressKey(book, id)];
    if (existing && existing.state !== "queued") continue;
    const p: Progress = existing ?? {
      book,
      state: "queued",
      stage: 0,
      dueAt: null,
      lastReviewedAt: null,
      knownCount: 0,
      unknownCount: 0,
      fuzzyCount: 0,
      unlockedDay: null,
      quotaDay: null,
      skippedDay: null,
    };
    p.state = "new";
    p.unlockedDay = today;
    store.progress[progressKey(book, id)] = p;
    unlocked.push({ ...toWord(book, i, catalog[i]!, p, (store.favourites ?? []).includes(progressKey(book, id))), state: "new", dueAt: null });
  }
  return unlocked;
}

function trimPendingToGoal(store: Store, today: string, dailyGoal: number, book: Book) {
  const { newLearned } = countedToday(store, today, book);
  const keep = Math.max(0, dailyGoal - newLearned);
  const pendingKeys = Object.entries(store.progress)
    .filter(([, p]) => p.book === book && p.state === "new")
    .map(([key]) => key)
    .sort((a, b) => Number(a.split(":")[1]) - Number(b.split(":")[1]));
  for (const key of pendingKeys.slice(keep)) {
    const p = store.progress[key]!;
    p.state = "queued";
    p.unlockedDay = null;
  }
}

function toDayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// --- Actions (same names/shapes as the Muse server actions) ---

async function getOverview(args: { today: string }): Promise<Overview> {
  const store = loadStore();
  const { currentBook } = store.settings;
  await topUpNewWords(store, args.today, currentBook);
  saveStore(store);

  const books = BOOKS.map((book) => {
    let learned = 0;
    let mastered = 0;
    for (const p of Object.values(store.progress)) {
      if (p.book !== book) continue;
      if (p.state === "learning" || p.state === "review" || p.state === "mastered") learned += 1;
      if (p.state === "mastered") mastered += 1;
    }
    return { book, direction: bookDirection(book), total: BOOK_SIZES[book], learned, mastered };
  });

  const catalog = await loadCatalog(currentBook);
  const partitions: Overview["partitions"] = { new: [], learning: [], review: [], mastered: [] };
  let queuedCount = 0;
  for (let i = 0; i < catalog.length; i++) {
    const p = store.progress[progressKey(currentBook, i + 1)];
    const state = p?.state ?? "queued";
    if (state === "queued") {
      queuedCount += 1;
      continue;
    }
    partitions[state].push(toWord(currentBook, i, catalog[i]!, p, (store.favourites ?? []).includes(progressKey(currentBook, i + 1))));
  }

  const total = catalog.length;
  const masteredCount = partitions.mastered.length;
  const learnedCount = partitions.learning.length + partitions.review.length + masteredCount;
  const todayRow = store.studyDays[args.today];
  const activity: Overview["activity"] = [];
  const todayDate = new Date(`${args.today}T00:00:00`);
  for (let i = 370; i >= 0; i--) {
    const key = toDayKey(new Date(todayDate.getTime() - i * DAY_MS));
    activity.push({ day: key, reviews: store.studyDays[key]?.reviews ?? 0 });
  }
  const counted = countedToday(store, args.today, currentBook);
  // Stats page: streak of consecutive study days ending today (or
  // yesterday, so an unfinished today does not break it), totals
  // across every book, and a deterministic word of the day.
  let streak = 0;
  {
    let cursor = new Date(`${args.today}T00:00:00`).getTime();
    if (!(store.studyDays[args.today]?.reviews > 0)) cursor -= DAY_MS;
    while (store.studyDays[toDayKey(new Date(cursor))]?.reviews > 0) {
      streak += 1;
      cursor -= DAY_MS;
    }
  }
  let totalLearned = 0;
  let totalMastered = 0;
  for (const entry of books) {
    totalLearned += entry.learned;
    totalMastered += entry.mastered;
  }
  let wordOfDay: Word | null = null;
  if (catalog.length) {
    let hash = 0;
    const seed = `${args.today}:${currentBook}`;
    for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    const idx = hash % catalog.length;
    wordOfDay = toWord(currentBook, idx, catalog[idx]!, store.progress[progressKey(currentBook, idx + 1)], (store.favourites ?? []).includes(progressKey(currentBook, idx + 1)));
  }
  return {
    settings: store.settings,
    books,
    total,
    remaining: total - masteredCount,
    queuedCount,
    learnedCount,
    masteredCount,
    progressPct: total ? Math.round((masteredCount / total) * 1000) / 10 : 0,
    partitions,
    favourites: [...(store.favourites ?? [])],
    pinyin: normalizePinyinProgress(store.pinyin),
    today: {
      day: args.today,
      seconds: todayRow?.seconds ?? 0,
      reviews: todayRow?.reviews ?? 0,
      wordsSeen: todayRow?.wordsSeen ?? 0,
      goal: store.settings.dailyGoal,
      newLearned: counted.newLearned,
      skippedKnown: counted.skippedKnown,
    },
    activity,
    stats: {
      streak,
      totalLearned,
      totalMastered,
      cardsToday: todayRow?.reviews ?? 0,
      cardsGoal: store.settings.cardsGoal,
      wordOfDay,
    },
  };
}

async function selectBook(args: { today: string; book: Book }): Promise<{ settings: Settings }> {
  const store = loadStore();
  store.settings.currentBook = args.book;
  await topUpNewWords(store, args.today, args.book);
  saveStore(store);
  return { settings: store.settings };
}

async function gradeWord(args: {
  wordId: number;
  grade: Grade;
  today: string;
  firstToday?: boolean;
}) {
  const store = loadStore();
  const book = store.settings.currentBook;
  const prev: Progress = store.progress[progressKey(book, args.wordId)] ?? {
    book,
    state: "new",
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
  const now = new Date();
  let state: State = prev.state === "queued" ? "new" : prev.state;
  let stage = prev.stage;
  let dueAt: string | null = prev.dueAt;
  let { knownCount, unknownCount, fuzzyCount } = prev;

  if (args.grade === "mastered") {
    state = "mastered";
    dueAt = null;
    knownCount += 1;
  } else if (args.grade === "unknown") {
    state = "learning";
    stage = 0;
    dueAt = new Date(now.getTime() + DAY_MS).toISOString();
    unknownCount += 1;
  } else if (args.grade === "fuzzy") {
    state = "learning";
    stage = Math.max(0, prev.stage - 1);
    dueAt = new Date(now.getTime() + DAY_MS).toISOString();
    fuzzyCount += 1;
  } else {
    knownCount += 1;
    if (prev.state === "new" || prev.state === "queued" || prev.state === "learning") {
      state = "review";
      stage = 1;
      dueAt = new Date(now.getTime() + (KNOWN_INTERVAL_DAYS[0] ?? 3) * DAY_MS).toISOString();
    } else {
      state = "review";
      stage = Math.min(prev.stage + 1, KNOWN_INTERVAL_DAYS.length);
      const days = KNOWN_INTERVAL_DAYS[Math.min(stage, KNOWN_INTERVAL_DAYS.length) - 1] ?? 30;
      dueAt = new Date(now.getTime() + days * DAY_MS).toISOString();
    }
  }

  const isNewWord = prev.state === "new" || prev.state === "queued";
  let { quotaDay, skippedDay } = prev;
  if (isNewWord && !quotaDay) {
    if (args.grade === "mastered") skippedDay = args.today;
    else quotaDay = args.today;
  }

  store.progress[progressKey(book, args.wordId)] = {
    book,
    state,
    stage,
    dueAt,
    lastReviewedAt: now.toISOString(),
    knownCount,
    unknownCount,
    fuzzyCount,
    unlockedDay: prev.unlockedDay ?? args.today,
    quotaDay,
    skippedDay,
  };
  const day = store.studyDays[args.today] ?? { seconds: 0, reviews: 0, wordsSeen: 0 };
  day.reviews += 1;
  if (args.firstToday) day.wordsSeen += 1;
  store.studyDays[args.today] = day;

  let replacement: Word | null = null;
  if (isNewWord && args.grade === "mastered" && !prev.quotaDay) {
    const unlocked = await topUpNewWords(store, args.today, book);
    replacement = unlocked[0] ?? null;
  }
  saveStore(store);
  const counted = countedToday(store, args.today, book);
  return {
    wordId: args.wordId,
    state,
    stage,
    dueAt,
    replacement,
    newLearned: counted.newLearned,
    skippedKnown: counted.skippedKnown,
  };
}

async function updateSettings(args: {
  today: string;
  dailyGoal: number;
  countdownSeconds: number;
  appearance: "light" | "dark";
  language?: UiLanguage;
  cardFront?: CardFrontDisplay;
  cardsGoal?: number;
  sounds?: boolean;
  toneColours?: boolean;
}): Promise<{ settings: Settings }> {
  const store = loadStore();
  store.settings = {
    ...store.settings,
    dailyGoal: args.dailyGoal,
    countdownSeconds: args.countdownSeconds,
    appearance: args.appearance,
    language: args.language ?? store.settings.language ?? "zh",
    cardFront: normalizeCardFront(args.cardFront ?? store.settings.cardFront),
    cardsGoal: [10, 20, 30, 50, 100].includes(args.cardsGoal ?? 0)
      ? (args.cardsGoal as number)
      : store.settings.cardsGoal,
    sounds: args.sounds ?? store.settings.sounds,
    toneColours: args.toneColours ?? store.settings.toneColours,
  };
  trimPendingToGoal(store, args.today, args.dailyGoal, store.settings.currentBook);
  await topUpNewWords(store, args.today, store.settings.currentBook);
  saveStore(store);
  return { settings: store.settings };
}

async function recordStudy(args: { today: string; seconds: number }): Promise<{ ok: true }> {
  const store = loadStore();
  const day = store.studyDays[args.today] ?? { seconds: 0, reviews: 0, wordsSeen: 0 };
  day.seconds += Math.min(3600, Math.max(0, args.seconds));
  store.studyDays[args.today] = day;
  saveStore(store);
  return { ok: true as const };
}

async function importN3Deck(args: { today: string }) {
  const catalog = await loadCatalog("N3");
  const store = loadStore();
  await topUpNewWords(store, args.today, store.settings.currentBook);
  saveStore(store);
  return {
    total: catalog.length,
    imported: false,
    matched: 0,
    withAudio: catalog.filter((w) => (w as Tuple)[9]).length,
  };
}

/* --------------------------- Favourites --------------------------- */
// Starred words （收藏）, keyed "BOOK:id" in the synced store, so they
// follow the account like progress/settings; guests keep them in
// localStorage. Order is the order they were starred.

async function toggleFavourite(args: {
  book: Book;
  wordId: number;
}): Promise<{ favourite: boolean; favourites: string[] }> {
  const store = loadStore();
  const key = progressKey(args.book, args.wordId);
  const favourites = normalizeFavourites(store.favourites);
  const at = favourites.indexOf(key);
  const favourite = at === -1;
  if (favourite) favourites.push(key);
  else favourites.splice(at, 1);
  store.favourites = favourites;
  saveStore(store);
  return { favourite, favourites: [...favourites] };
}

/** Every favourite word across all books, most recently starred last. */
async function listFavourites(): Promise<Word[]> {
  const store = loadStore();
  const favourites = normalizeFavourites(store.favourites);
  const byBook = new Map<Book, number[]>();
  for (const key of favourites) {
    const [book, idText] = key.split(":");
    const ids = byBook.get(book as Book) ?? [];
    ids.push(Number(idText));
    byBook.set(book as Book, ids);
  }
  const words = new Map<string, Word>();
  await Promise.all(
    [...byBook.entries()].map(async ([book, ids]) => {
      const catalog = await loadCatalog(book);
      for (const id of ids) {
        const tuple = catalog[id - 1];
        if (tuple) {
          words.set(
            progressKey(book, id),
            toWord(book, id - 1, tuple, store.progress[progressKey(book, id)], true),
          );
        }
      }
    }),
  );
  return favourites
    .map((key) => words.get(key))
    .filter((w): w is Word => Boolean(w));
}

/* --------------------------- Pinyin chart --------------------------- */
// Tone/initial/final mastery for the Chinese direction, keyed by tile
// id ("tone:1", "initial:zh", "final:ang") in the synced store.

async function recordPinyin(args: {
  id: string;
  correct: boolean;
}): Promise<{ pinyin: PinyinProgress }> {
  const store = loadStore();
  if (isPinyinItemId(args.id)) {
    store.pinyin = applyPinyinResult(
      normalizePinyinProgress(store.pinyin),
      args.id,
      args.correct,
    );
    saveStore(store);
  }
  return { pinyin: normalizePinyinProgress(store.pinyin) };
}

/* ------------------------- Dictionary search ------------------------- */
// Search ONLY within the bundled JLPT N5-N1 + HSK1-6 catalogs
// (~16k words). Catalogs stay lazy: nothing here runs until the
// dictionary tab first opens (prepareDictionary), after which the
// per-book chunks are cached by loadCatalog like everywhere else.

export type DictionaryScope = "all" | "jlpt" | "hsk";
export interface DictionarySearchResult {
  /** Total matches before the result cap. */
  total: number;
  /** Top matches, exact > prefix > contains, capped. */
  results: Word[];
}
const DICTIONARY_RESULT_CAP = 50;

/** Load every book catalog once (first dictionary open). */
async function prepareDictionary(): Promise<{ total: number }> {
  const catalogs = await Promise.all(BOOKS.map((book) => loadCatalog(book)));
  return { total: catalogs.reduce((sum, c) => sum + c.length, 0) };
}

/** Katakana -> hiragana so the two scripts match interchangeably. */
const toHiragana = (s: string) =>
  s.replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));

/** Latin form for romaji/pinyin matching: lowercase, tone marks and
 * spacing/punctuation removed, ü folded to u (also matches "v" input
 * via the query side below). */
const normalizeLatin = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ü/g, "u")
    .replace(/[\s'’\-·.]/g, "");

/** 0 exact, 1 prefix, 2 contains, Infinity no match. */
function matchKind(field: string, query: string): number {
  if (!field || !query) return Infinity;
  if (field === query) return 0;
  if (field.startsWith(query)) return 1;
  if (field.includes(query)) return 2;
  return Infinity;
}

async function searchDictionary(args: {
  query: string;
  scope: DictionaryScope;
}): Promise<DictionarySearchResult> {
  const raw = args.query.trim().toLowerCase();
  if (!raw) return { total: 0, results: [] };
  const kanaQuery = toHiragana(raw);
  const latinQuery = normalizeLatin(raw);
  // Pinyin typed with v for ü (nv = nü) should still match.
  const latinQueryV = latinQuery.replace(/v/g, "u");
  const books = BOOKS.filter(
    (book) =>
      args.scope === "all" ||
      (args.scope === "hsk") === (bookDirection(book) === "zh"),
  );
  const store = loadStore();
  const scored: { word: Word; score: number; bookIndex: number }[] = [];
  await Promise.all(
    books.map(async (book, bookIndex) => {
      const catalog = await loadCatalog(book);
      for (let i = 0; i < catalog.length; i++) {
        const word = toWord(book, i, catalog[i]!, store.progress[progressKey(book, i + 1)], (store.favourites ?? []).includes(progressKey(book, i + 1)));
        // Field priority: headword, reading, romanization, meaning.
        const fields: [number, number][] = [
          [0, Math.min(matchKind(word.headword.toLowerCase(), raw), matchKind(toHiragana(word.headword), kanaQuery))],
          [1, Math.min(matchKind(toHiragana(word.reading), kanaQuery), matchKind(normalizeLatin(word.reading), latinQuery))],
          [2, Math.min(matchKind(normalizeLatin(word.romanization), latinQuery), matchKind(normalizeLatin(word.romanization), latinQueryV))],
          [3, matchKind(word.meaning.toLowerCase(), raw)],
        ];
        let best = Infinity;
        for (const [priority, kind] of fields) {
          if (kind !== Infinity) best = Math.min(best, kind * 10 + priority);
        }
        if (best !== Infinity) scored.push({ word, score: best, bookIndex });
      }
    }),
  );
  scored.sort(
    (a, b) => a.score - b.score || a.bookIndex - b.bookIndex || a.word.id - b.word.id,
  );
  return {
    total: scored.length,
    results: scored.slice(0, DICTIONARY_RESULT_CAP).map((s) => s.word),
  };
}

/**
 * Every word in the current book, studied or not (unlimited mode).
 * getOverview only returns unlocked/studied partitions; the queued
 * remainder of the book lives only in the catalog, so unlimited
 * sessions load it through here. States/due dates come from the
 * store exactly as in the overview partitions.
 */
async function getBookWords(): Promise<Word[]> {
  const store = loadStore();
  const book = store.settings.currentBook;
  const catalog = await loadCatalog(book);
  return catalog.map((tuple, i) =>
    toWord(
      book,
      i,
      tuple,
      store.progress[progressKey(book, i + 1)],
      (store.favourites ?? []).includes(progressKey(book, i + 1)),
    ),
  );
}

export const api = {
  getOverview,
  getBookWords,
  selectBook,
  gradeWord,
  updateSettings,
  recordStudy,
  importN3Deck,
  prepareDictionary,
  searchDictionary,
  toggleFavourite,
  listFavourites,
  recordPinyin,
};

export type ApiResponse<T, K extends keyof T> = T[K] extends (
  ...args: never[]
) => Promise<infer R>
  ? R
  : never;
export type ApiRequest<T, K extends keyof T> = T[K] extends (
  arg: infer A,
) => Promise<unknown>
  ? A
  : never;
