// Logic tests for src/sessionQueue.ts — plain asserts, no framework.
// Run with either:  bun scripts/test-session-queue.mjs
//                   node scripts/test-session-queue.mjs
// Exits nonzero if any check fails.

import assert from "node:assert/strict";
import {
  interleaveSession,
  requeueAfterGrade,
  UNKNOWN_REQUEUE_AFTER,
  FUZZY_REQUEUE_AFTER,
  MAX_FUZZY_REQUEUES,
} from "../src/sessionQueue.ts";

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`FAIL - ${name}\n  ${err.message}`);
  }
}

const cards = (ids) => ids.map((id) => ({ id }));
const idsOf = (items) => items.map((item) => item.id);
const range = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

// --- interleaveSession: composition ---------------------------------------

check("10 reviews + 10 new alternate review,new,...", () => {
  const result = interleaveSession(cards(range(1, 10)), cards(range(101, 110)));
  assert.deepEqual(
    idsOf(result),
    range(1, 10).flatMap((id) => [id, id + 100]),
  );
});

check("100 reviews + 5 new: first 10 contain 5 new, nothing dropped", () => {
  const result = interleaveSession(cards(range(1, 100)), cards(range(1001, 1005)));
  assert.deepEqual(idsOf(result.slice(0, 10)), [
    1, 1001, 2, 1002, 3, 1003, 4, 1004, 5, 1005,
  ]);
  assert.equal(result.length, 105);
  assert.equal(new Set(idsOf(result)).size, 105);
  // Remaining reviews follow in their original order.
  assert.deepEqual(idsOf(result.slice(10)), range(6, 100));
});

check("new word guaranteed by 2nd card when both kinds exist", () => {
  const result = interleaveSession(cards(range(1, 50)), cards([999]));
  assert.equal(result[0].id, 1);
  assert.equal(result[1].id, 999);
});

check("0 reviews: new words only, order preserved", () => {
  assert.deepEqual(idsOf(interleaveSession([], cards([7, 3, 9]))), [7, 3, 9]);
});

check("0 new: reviews only, order preserved", () => {
  assert.deepEqual(idsOf(interleaveSession(cards([7, 3, 9]), [])), [7, 3, 9]);
});

check("both empty: empty session", () => {
  assert.deepEqual(interleaveSession([], []), []);
});

check("internal order of each list is preserved", () => {
  const result = interleaveSession(cards([5, 3, 9]), cards([7, 1]));
  assert.deepEqual(idsOf(result), [5, 7, 3, 1, 9]);
});

check("duplicate id across lists: review copy kept, no dup, new still 2nd", () => {
  const reviews = [
    { id: 1, kind: "review" },
    { id: 2, kind: "review" },
  ];
  const news = [
    { id: 1, kind: "new" },
    { id: 3, kind: "new" },
  ];
  const result = interleaveSession(reviews, news);
  assert.deepEqual(idsOf(result), [1, 3, 2]);
  assert.equal(result[0].kind, "review");
});

check("duplicate ids within a list are dropped", () => {
  const result = interleaveSession(cards([1, 1, 2]), cards([3, 3]));
  assert.deepEqual(idsOf(result), [1, 3, 2]);
});

// --- requeueAfterGrade: unknown -------------------------------------------

check(`unknown requeues after ${UNKNOWN_REQUEUE_AFTER} other cards`, () => {
  const { queue, done, fuzzyRequeues } = requeueAfterGrade(range(1, 10), "unknown", 0);
  assert.deepEqual(queue, [2, 3, 4, 1, 5, 6, 7, 8, 9, 10]);
  assert.equal(done, false);
  assert.equal(fuzzyRequeues, 0);
});

check("unknown with exactly 3 cards behind goes to the end", () => {
  assert.deepEqual(requeueAfterGrade([1, 2, 3, 4], "unknown", 0).queue, [2, 3, 4, 1]);
});

check("unknown with fewer than 3 behind goes to the end", () => {
  assert.deepEqual(requeueAfterGrade([1, 2], "unknown", 0).queue, [2, 1]);
  const single = requeueAfterGrade([1], "unknown", 0);
  assert.deepEqual(single.queue, [1]);
  assert.equal(single.done, false);
});

// --- requeueAfterGrade: fuzzy spacing + cap --------------------------------

check(`fuzzy requeues after ${FUZZY_REQUEUE_AFTER} other cards and counts up`, () => {
  const first = requeueAfterGrade(range(1, 12), "fuzzy", 0);
  assert.deepEqual(first.queue, [2, 3, 4, 5, 6, 7, 8, 9, 1, 10, 11, 12]);
  assert.equal(first.done, false);
  assert.equal(first.fuzzyRequeues, 1);

  const second = requeueAfterGrade(range(1, 12), "fuzzy", first.fuzzyRequeues);
  assert.deepEqual(second.queue, first.queue);
  assert.equal(second.done, false);
  assert.equal(second.fuzzyRequeues, 2);
});

check(`fuzzy cap: grade #${MAX_FUZZY_REQUEUES + 1} removes the card, done`, () => {
  const third = requeueAfterGrade(range(1, 12), "fuzzy", MAX_FUZZY_REQUEUES);
  assert.deepEqual(third.queue, range(2, 12));
  assert.equal(third.done, true);
  assert.equal(third.fuzzyRequeues, MAX_FUZZY_REQUEUES);
});

check("fuzzy with fewer than 8 behind goes to the end", () => {
  const { queue, done, fuzzyRequeues } = requeueAfterGrade([1, 2, 3], "fuzzy", 0);
  assert.deepEqual(queue, [2, 3, 1]);
  assert.equal(done, false);
  assert.equal(fuzzyRequeues, 1);
});

// --- requeueAfterGrade: known / mastered -----------------------------------

check("known removes the card, done, fuzzy count unchanged", () => {
  const { queue, done, fuzzyRequeues } = requeueAfterGrade([1, 2, 3], "known", 1);
  assert.deepEqual(queue, [2, 3]);
  assert.equal(done, true);
  assert.equal(fuzzyRequeues, 1);
});

check("mastered removes the card, done, fuzzy count unchanged", () => {
  const { queue, done, fuzzyRequeues } = requeueAfterGrade([1, 2, 3], "mastered", 2);
  assert.deepEqual(queue, [2, 3]);
  assert.equal(done, true);
  assert.equal(fuzzyRequeues, 2);
});

// --- purity / edges ---------------------------------------------------------

check("inputs are not mutated", () => {
  const reviews = cards([1, 2]);
  const news = cards([3, 4]);
  const queueIds = [1, 2, 3, 4, 5];
  interleaveSession(reviews, news);
  requeueAfterGrade(queueIds, "unknown", 0);
  assert.deepEqual(idsOf(reviews), [1, 2]);
  assert.deepEqual(idsOf(news), [3, 4]);
  assert.deepEqual(queueIds, [1, 2, 3, 4, 5]);
});

check("empty queue is a no-op reporting done", () => {
  assert.deepEqual(requeueAfterGrade([], "unknown", 0), {
    queue: [],
    done: true,
    fuzzyRequeues: 0,
  });
});

// --- summary ----------------------------------------------------------------

if (failures.length > 0) {
  console.error(`\n${passed} passed, ${failures.length} failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log(`\n${passed} passed, 0 failed`);
