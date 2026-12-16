/**
 * sessionQueue.ts — pure session-composition logic for Tango flashcards.
 *
 * No React, no I/O, and no mutation of inputs: every function returns new
 * arrays, so callers can put results straight into React state.
 *
 * Why this exists
 * ---------------
 * Building a session as "all due reviews first, then new words" makes the
 * session review-only for a long stretch whenever the review backlog is
 * large — the learner may never reach new vocabulary. Both session modes
 * (normal daily and unlimited whole-book) therefore build and advance their
 * queue the same way:
 *
 *   const cards = interleaveSession(dueReviews, newWords);
 *   // show cards[0], grade it, then advance the id queue:
 *   const next = requeueAfterGrade(queueIds, grade, fuzzyCountFor(id));
 *
 * How *many* reviews / new words enter a session (daily caps, whole-book
 * size) is caller policy. This module only decides their order, and how a
 * graded card re-enters the queue. Spaced-repetition scheduling (intervals,
 * due dates) also lives elsewhere; `done` here only means "leaves this
 * session's queue".
 */

/** Anything that can sit in a session queue; only identity matters here. */
export interface SessionItem {
  readonly id: number;
}

/** The four grades a card can receive. */
export type Grade = "unknown" | "fuzzy" | "known" | "mastered";

/** Result of advancing the queue after grading its head card. */
export interface RequeueResult {
  /** New queue (head = next card to show). Never the input array. */
  queue: number[];
  /** True when the graded card leaves the session for good. */
  done: boolean;
  /**
   * Updated fuzzy-requeue count for the graded card. The caller stores this
   * per word id (e.g. in a Map) and passes it back on the next grade.
   */
  fuzzyRequeues: number;
}

/** An "unknown" card comes back after this many other cards. */
export const UNKNOWN_REQUEUE_AFTER = 3;

/** A "fuzzy" card comes back after this many other cards. */
export const FUZZY_REQUEUE_AFTER = 8;

/** A card may be fuzzy-requeued at most this many times per session. */
export const MAX_FUZZY_REQUEUES = 2;

/**
 * Mix due reviews with new vocabulary into one session queue.
 *
 * Algorithm
 * ---------
 * 1. Dedupe by id, reviews first: if an id appears in both lists (or twice
 *    in one list) only the first occurrence survives — the review copy wins,
 *    since that word is already due. Deduping up front means a dropped
 *    duplicate never consumes a turn in the alternation below.
 * 2. Alternate review, new, review, new, … while both lists have cards
 *    left, preserving each list's internal order.
 * 3. Append whatever remains of the longer list, in its original order.
 *    Nothing is dropped: capping session size is the caller's job.
 *
 * Guarantees
 * ----------
 * - While both kinds remain, reviews are at most ~50% of the cards shown,
 *   so a big review backlog cannot crowd out new words.
 * - When both lists are non-empty, a new word is guaranteed by the 2nd card.
 * - Internal order of each input list is preserved; no id appears twice.
 *
 * Example: 100 reviews + 5 new → the first 10 cards are 5 reviews and
 * 5 new alternating; the remaining 95 reviews follow in order.
 */
export function interleaveSession<T extends SessionItem>(
  reviews: readonly T[],
  news: readonly T[],
): T[] {
  const seen = new Set<number>();
  const dedupe = (items: readonly T[]): T[] =>
    items.filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });

  const reviewQueue = dedupe(reviews);
  const newQueue = dedupe(news);

  const result: T[] = [];
  const paired = Math.min(reviewQueue.length, newQueue.length);
  for (let i = 0; i < paired; i++) {
    result.push(reviewQueue[i], newQueue[i]);
  }
  // At most one of these slices is non-empty.
  result.push(...reviewQueue.slice(paired), ...newQueue.slice(paired));
  return result;
}

/**
 * Advance the queue after grading its head card (`queueIds[0]`).
 *
 * - "unknown": reinserted after {@link UNKNOWN_REQUEUE_AFTER} other cards
 *   (or at the end when fewer remain) so it is relearned soon, but not
 *   immediately. `done` is false; there is no cap on unknown requeues.
 * - "fuzzy": reinserted after {@link FUZZY_REQUEUE_AFTER} other cards (or
 *   at the end), at most {@link MAX_FUZZY_REQUEUES} times per word per
 *   session. On the next fuzzy grade after that, the card is removed and
 *   `done` is true, so a stubborn word cannot loop forever.
 * - "known" / "mastered": removed from the queue, `done` is true.
 *
 * `fuzzyRequeuesSoFar` is the caller's per-word count from previous grades
 * in this session; the returned `fuzzyRequeues` replaces it. It is only
 * incremented by a fuzzy requeue — other grades pass it through unchanged.
 * The input array is not mutated. An empty queue is a no-op that reports
 * `done: true`.
 */
export function requeueAfterGrade(
  queueIds: readonly number[],
  grade: Grade,
  fuzzyRequeuesSoFar: number,
): RequeueResult {
  const priorFuzzy = Math.max(0, Math.trunc(fuzzyRequeuesSoFar) || 0);

  if (queueIds.length === 0) {
    return { queue: [], done: true, fuzzyRequeues: priorFuzzy };
  }

  const [gradedId, ...rest] = queueIds;
  const insertAfter = (gap: number): number[] => {
    const at = Math.min(gap, rest.length);
    return [...rest.slice(0, at), gradedId, ...rest.slice(at)];
  };

  switch (grade) {
    case "unknown":
      return {
        queue: insertAfter(UNKNOWN_REQUEUE_AFTER),
        done: false,
        fuzzyRequeues: priorFuzzy,
      };
    case "fuzzy":
      if (priorFuzzy >= MAX_FUZZY_REQUEUES) {
        return { queue: rest, done: true, fuzzyRequeues: priorFuzzy };
      }
      return {
        queue: insertAfter(FUZZY_REQUEUE_AFTER),
        done: false,
        fuzzyRequeues: priorFuzzy + 1,
      };
    case "known":
    case "mastered":
      return { queue: rest, done: true, fuzzyRequeues: priorFuzzy };
  }
}
