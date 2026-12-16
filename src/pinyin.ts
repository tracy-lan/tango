/*
 * Pinyin sound chart for the Chinese (HSK) direction: tones, initials
 * （声母） and finals （韵母）, laid out like a Duolingo-style chart
 * (inspiration only — own data, own styling). Pure data + practice
 * logic so it can be unit-tested without the UI.
 *
 * Audio: `audioStem` is a toned syllable stem in the hugolpz/audio-cmn
 * syllabs set (see cmnAudio.ts), e.g. "bo1" for initial b (initials are
 * pronounced with a helper vowel: b = bo, zh = zhi, …). `ttsHanzi` is
 * the text-to-speech fallback when no recording can play.
 */

export type PinyinSection = "tones" | "initials" | "finals";

export interface PinyinItem {
  /** Stable store key, e.g. "tone:1", "initial:zh", "final:ang". */
  id: string;
  section: PinyinSection;
  /** Row within the section (distractors prefer the same row). */
  row: number;
  /** Tile label: "mā", "zh", "ang", … */
  label: string;
  /** Small line under the label: example syllable / hanzi. */
  sub: string;
  /** Toned syllable stem for the cmn recording, e.g. "ma3". */
  audioStem: string;
  /** Hanzi read by TTS when the recording is unavailable. */
  ttsHanzi: string;
}

/** Correct answers needed for a tile's progress bar to fill. */
export const PINYIN_MASTERY_TARGET = 5;

export interface PinyinEntry {
  correct: number;
  attempts: number;
}
export type PinyinProgress = Record<string, PinyinEntry>;

const tone = (
  n: number,
  label: string,
  hanzi: string,
): PinyinItem => ({
  id: `tone:${n}`,
  section: "tones",
  row: 0,
  label,
  sub: hanzi,
  audioStem: `ma${n}`,
  ttsHanzi: hanzi,
});

export const PINYIN_TONES: PinyinItem[] = [
  tone(1, "mā", "妈"),
  tone(2, "má", "麻"),
  tone(3, "mǎ", "马"),
  tone(4, "mà", "骂"),
  tone(5, "ma", "吗"),
];

/** [initial, pronounced-as syllable (label sub), audio stem, TTS hanzi] */
const INITIAL_ROWS: [string, string, string, string][][] = [
  [
    ["b", "bo", "bo1", "博"],
    ["p", "po", "po1", "坡"],
    ["m", "mo", "mo1", "摸"],
    ["f", "fo", "fo2", "佛"],
  ],
  [
    ["d", "de", "de1", "德"],
    ["t", "te", "te4", "特"],
    ["n", "ne", "ne1", "呢"],
    ["l", "le", "le1", "勒"],
  ],
  [
    ["g", "ge", "ge1", "哥"],
    ["k", "ke", "ke1", "科"],
    ["h", "he", "he1", "喝"],
  ],
  [
    ["j", "ji", "ji1", "鸡"],
    ["q", "qi", "qi1", "七"],
    ["x", "xi", "xi1", "西"],
  ],
  [
    ["zh", "zhi", "zhi1", "知"],
    ["ch", "chi", "chi1", "吃"],
    ["sh", "shi", "shi1", "诗"],
    ["r", "ri", "ri4", "日"],
  ],
  [
    ["z", "zi", "zi1", "资"],
    ["c", "ci", "ci1", "雌"],
    ["s", "si", "si1", "思"],
  ],
  [
    ["y", "yi", "yi1", "衣"],
    ["w", "wu", "wu1", "屋"],
  ],
];

export const PINYIN_INITIAL_ROWS: PinyinItem[][] = INITIAL_ROWS.map((row, r) =>
  row.map(([label, sub, audioStem, ttsHanzi]) => ({
    id: `initial:${label}`,
    section: "initials" as const,
    row: r,
    label,
    sub,
    audioStem,
    ttsHanzi,
  })),
);

/** [final, example "hanzi pinyin" sub, audio stem, TTS hanzi] */
const FINAL_ROWS: [string, string, string, string][][] = [
  [
    ["a", "啊 ā", "a1", "啊"],
    ["o", "哦 ō", "o1", "哦"],
    ["e", "鹅 é", "e2", "鹅"],
    ["i", "衣 yī", "yi1", "衣"],
    ["u", "屋 wū", "wu1", "屋"],
    ["ü", "鱼 yú", "yu2", "鱼"],
  ],
  [
    ["ai", "爱 ài", "ai4", "爱"],
    ["ei", "诶 ēi", "ei1", "诶"],
    ["ui", "威 wēi", "wei1", "威"],
  ],
  [
    ["ao", "熬 áo", "ao2", "熬"],
    ["ou", "欧 ōu", "ou1", "欧"],
    ["iu", "优 yōu", "you1", "优"],
  ],
  [
    ["ie", "椰 yē", "ye1", "椰"],
    ["üe", "月 yuè", "yue4", "月"],
    ["er", "耳 ěr", "er3", "耳"],
  ],
  [
    ["an", "安 ān", "an1", "安"],
    ["en", "恩 ēn", "en1", "恩"],
    ["in", "音 yīn", "yin1", "音"],
    ["un", "问 wèn", "wen4", "问"],
    ["ün", "云 yún", "yun2", "云"],
  ],
  [
    ["ang", "昂 áng", "ang2", "昂"],
    ["eng", "风 fēng", "feng1", "风"],
    ["ing", "英 yīng", "ying1", "英"],
    ["ong", "空 kōng", "kong1", "空"],
  ],
];

export const PINYIN_FINAL_ROWS: PinyinItem[][] = FINAL_ROWS.map((row, r) =>
  row.map(([label, sub, audioStem, ttsHanzi]) => ({
    id: `final:${label}`,
    section: "finals" as const,
    row: r,
    label,
    sub,
    audioStem,
    ttsHanzi,
  })),
);

export const PINYIN_ITEMS: PinyinItem[] = [
  ...PINYIN_TONES,
  ...PINYIN_INITIAL_ROWS.flat(),
  ...PINYIN_FINAL_ROWS.flat(),
];

const ITEM_IDS = new Set(PINYIN_ITEMS.map((item) => item.id));
export const isPinyinItemId = (id: unknown): id is string =>
  typeof id === "string" && ITEM_IDS.has(id);

/** Coerce untrusted store JSON into valid pinyin progress. */
export function normalizePinyinProgress(raw: unknown): PinyinProgress {
  const out: PinyinProgress = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isPinyinItemId(id) || !value || typeof value !== "object") continue;
    const entry = value as Partial<PinyinEntry>;
    const correct = Math.max(0, Math.floor(Number(entry.correct) || 0));
    const attempts = Math.max(correct, Math.floor(Number(entry.attempts) || 0));
    if (attempts > 0) out[id] = { correct, attempts };
  }
  return out;
}

/** 0..1 fill for a tile's progress bar. */
export function pinyinMastery(progress: PinyinProgress, id: string): number {
  const correct = progress[id]?.correct ?? 0;
  return Math.min(1, correct / PINYIN_MASTERY_TARGET);
}

export const pinyinMasteredCount = (progress: PinyinProgress): number =>
  PINYIN_ITEMS.filter((item) => pinyinMastery(progress, item.id) >= 1).length;

/** Record one practice answer; returns a new progress object. */
export function applyPinyinResult(
  progress: PinyinProgress,
  id: string,
  correct: boolean,
): PinyinProgress {
  if (!isPinyinItemId(id)) return progress;
  const prev = progress[id] ?? { correct: 0, attempts: 0 };
  return {
    ...progress,
    [id]: {
      correct: prev.correct + (correct ? 1 : 0),
      attempts: prev.attempts + 1,
    },
  };
}

/**
 * Merge two devices' progress (cloud sync): per tile keep the larger
 * counts, like the favourites union — practice on either device
 * survives, and re-merging the same copy never double-counts.
 */
export function mergePinyinProgress(
  a: PinyinProgress,
  b: PinyinProgress,
): PinyinProgress {
  const out: PinyinProgress = { ...a };
  for (const [id, entry] of Object.entries(b)) {
    const prev = out[id];
    out[id] = prev
      ? {
          correct: Math.max(prev.correct, entry.correct),
          attempts: Math.max(prev.attempts, entry.attempts),
        }
      : entry;
  }
  return out;
}

export interface PinyinQuestion {
  answer: PinyinItem;
  /** Answer + distractors, shuffled. Tones offer all five. */
  options: PinyinItem[];
}

function shuffle<T>(items: T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/**
 * One hear-and-choose question. The answer is weighted toward tiles
 * with fewer correct answers (and recent misses), never repeating
 * `excludeId` (the previous question). Distractors come from the same
 * section, preferring the same row, so initials test against initials
 * and finals against finals; tones offer all five ma variants.
 */
export function buildPinyinQuestion(
  progress: PinyinProgress,
  rng: () => number = Math.random,
  excludeId?: string,
): PinyinQuestion {
  const pool = PINYIN_ITEMS.filter((item) => item.id !== excludeId);
  const weights = pool.map((item) => {
    const entry = progress[item.id];
    const correct = Math.min(entry?.correct ?? 0, PINYIN_MASTERY_TARGET);
    const misses = (entry?.attempts ?? 0) - (entry?.correct ?? 0);
    // Unmastered tiles dominate; mastered ones still revisit rarely.
    if (correct >= PINYIN_MASTERY_TARGET) return 0.25;
    return 6 + (PINYIN_MASTERY_TARGET - correct) * 2 + Math.min(misses, 3);
  });
  let roll = rng() * weights.reduce((sum, w) => sum + w, 0);
  let answer = pool[pool.length - 1] as PinyinItem;
  for (let i = 0; i < pool.length; i++) {
    roll -= weights[i] as number;
    if (roll <= 0) {
      answer = pool[i] as PinyinItem;
      break;
    }
  }

  const sameSection = PINYIN_ITEMS.filter(
    (item) => item.section === answer.section && item.id !== answer.id,
  );
  const sameRow = sameSection.filter((item) => item.row === answer.row);
  const rest = sameSection.filter((item) => item.row !== answer.row);
  const wanted = answer.section === "tones" ? sameSection.length : 3;
  const distractors = [
    ...shuffle(sameRow, rng),
    ...shuffle(rest, rng),
  ].slice(0, wanted);
  return { answer, options: shuffle([answer, ...distractors], rng) };
}
