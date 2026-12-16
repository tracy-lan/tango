// Pure selection logic for the 拼写练习 setup sheet: which source
// pool, how many words, optional hand-picked words, shuffle on/off.
// Kept free of React/api imports so scripts/test-spelling-setup.mjs
// can exercise it directly.

export type SpellingPoolKind =
  | "studied"
  | "due"
  | "mistakes"
  | "favourites"
  | "new"
  | "book";

export const SPELLING_POOL_KINDS: SpellingPoolKind[] = [
  "studied",
  "due",
  "mistakes",
  "favourites",
  "new",
  "book",
];

/** Session-size choices; "all" means the whole (selected) pool. */
export const SPELLING_COUNT_OPTIONS = [5, 10, 20, 30, 50, "all"] as const;
export type SpellingCount = (typeof SPELLING_COUNT_OPTIONS)[number];

export interface SpellingWordLike {
  id: number;
  book: string;
  headword: string;
  reading: string;
  romanization: string;
  meaning: string;
}

/** Stable identity across books (favourites can span books). */
export const spellingWordKey = (word: { book: string; id: number }): string =>
  `${word.book}:${word.id}`;

export interface SpellingSelection {
  count: SpellingCount;
  shuffle: boolean;
  /** Hand-pick mode: only `selectedKeys` are eligible. */
  pickSpecific: boolean;
  selectedKeys: ReadonlySet<string>;
}

/** Words eligible under the current selection (before count/shuffle). */
export function eligibleSpellingWords<T extends SpellingWordLike>(
  pool: readonly T[],
  selection: Pick<SpellingSelection, "pickSpecific" | "selectedKeys">,
): T[] {
  if (!selection.pickSpecific) return [...pool];
  return pool.filter((word) => selection.selectedKeys.has(spellingWordKey(word)));
}

/** How many words a session would actually test (0 = cannot start). */
export function spellingSessionSize(
  eligibleLength: number,
  selection: Pick<SpellingSelection, "count">,
): number {
  if (eligibleLength <= 0) return 0;
  return selection.count === "all"
    ? eligibleLength
    : Math.min(selection.count, eligibleLength);
}

export function shuffleCopy<T>(items: readonly T[], rng: () => number = Math.random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const a = out[i];
    const b = out[j];
    if (a != null && b != null) {
      out[i] = b;
      out[j] = a;
    }
  }
  return out;
}

/**
 * Resolve the setup choices into the session queue: eligible words
 * (hand-picked subset when pick mode is on), shuffled when asked,
 * capped at the chosen count. Order is preserved when shuffle is
 * off, so hand-picked words test in pool order.
 */
export function resolveSpellingQueue<T extends SpellingWordLike>(
  pool: readonly T[],
  selection: SpellingSelection,
  rng: () => number = Math.random,
): T[] {
  const eligible = eligibleSpellingWords(pool, selection);
  const ordered = selection.shuffle ? shuffleCopy(eligible, rng) : eligible;
  return selection.count === "all" ? ordered : ordered.slice(0, selection.count);
}

/** Search filter for the hand-pick checklist. */
export function filterSpellingWords<T extends SpellingWordLike>(
  pool: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...pool];
  const kanaFold = (text: string) =>
    text.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
  const foldedQuery = kanaFold(q);
  return pool.filter((word) =>
    [word.headword, word.reading, word.romanization, word.meaning].some((field) =>
      kanaFold(field.toLowerCase()).includes(foldedQuery),
    ),
  );
}
