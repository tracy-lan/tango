// Logic tests for src/pinyin.ts — plain asserts, no framework.
// Run: bun scripts/test-pinyin.mjs

import assert from "node:assert/strict";
import {
  PINYIN_FINAL_ROWS,
  PINYIN_INITIAL_ROWS,
  PINYIN_ITEMS,
  PINYIN_MASTERY_TARGET,
  PINYIN_TONES,
  applyPinyinResult,
  buildPinyinQuestion,
  isPinyinItemId,
  mergePinyinProgress,
  normalizePinyinProgress,
  pinyinMasteredCount,
  pinyinMastery,
} from "../src/pinyin.ts";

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

// Deterministic rng for question generation.
const seeded = (seed) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

check("chart contents: 5 tones, 23 initials, 24 finals, unique ids", () => {
  assert.deepEqual(PINYIN_TONES.map((i) => i.label), ["mā", "má", "mǎ", "mà", "ma"]);
  assert.equal(PINYIN_INITIAL_ROWS.flat().length, 23);
  assert.equal(PINYIN_FINAL_ROWS.flat().length, 24);
  assert.equal(PINYIN_ITEMS.length, 52);
  assert.equal(new Set(PINYIN_ITEMS.map((i) => i.id)).size, 52);
  assert.deepEqual(
    PINYIN_INITIAL_ROWS.map((row) => row.map((i) => i.label).join(" ")),
    ["b p m f", "d t n l", "g k h", "j q x", "zh ch sh r", "z c s", "y w"],
  );
  assert.deepEqual(
    PINYIN_FINAL_ROWS.map((row) => row.map((i) => i.label).join(" ")),
    ["a o e i u ü", "ai ei ui", "ao ou iu", "ie üe er", "an en in un ün", "ang eng ing ong"],
  );
});

check("every tile has an audio stem and TTS fallback", () => {
  for (const item of PINYIN_ITEMS) {
    assert.match(item.audioStem, /^[a-z]+[1-5]$/, item.id);
    assert.ok(item.ttsHanzi.length > 0, item.id);
    assert.ok(isPinyinItemId(item.id));
  }
  assert.equal(isPinyinItemId("initial:xx"), false);
  assert.equal(isPinyinItemId(42), false);
});

check("mastery fills after target correct answers, caps at 1", () => {
  let progress = {};
  for (let i = 0; i < PINYIN_MASTERY_TARGET; i++) {
    progress = applyPinyinResult(progress, "initial:zh", true);
  }
  assert.equal(pinyinMastery(progress, "initial:zh"), 1);
  progress = applyPinyinResult(progress, "initial:zh", true);
  assert.equal(pinyinMastery(progress, "initial:zh"), 1);
  assert.equal(pinyinMasteredCount(progress), 1);
  const missed = applyPinyinResult({}, "final:ang", false);
  assert.equal(pinyinMastery(missed, "final:ang"), 0);
  assert.deepEqual(missed["final:ang"], { correct: 0, attempts: 1 });
  // Unknown ids are ignored, input not mutated.
  assert.deepEqual(applyPinyinResult(progress, "nope", true), progress);
});

check("normalize drops junk, clamps attempts >= correct", () => {
  const out = normalizePinyinProgress({
    "tone:1": { correct: 3, attempts: 2 },
    "tone:9": { correct: 9, attempts: 9 },
    "initial:b": "junk",
    "final:a": { correct: -2, attempts: 0 },
    bogus: { correct: 1, attempts: 1 },
  });
  assert.deepEqual(out, { "tone:1": { correct: 3, attempts: 3 } });
  assert.deepEqual(normalizePinyinProgress(null), {});
  assert.deepEqual(normalizePinyinProgress("x"), {});
});

check("merge keeps per-tile max from both devices", () => {
  const merged = mergePinyinProgress(
    { "tone:1": { correct: 5, attempts: 6 }, "initial:b": { correct: 1, attempts: 1 } },
    { "tone:1": { correct: 2, attempts: 9 }, "final:ai": { correct: 3, attempts: 3 } },
  );
  assert.deepEqual(merged, {
    "tone:1": { correct: 5, attempts: 9 },
    "initial:b": { correct: 1, attempts: 1 },
    "final:ai": { correct: 3, attempts: 3 },
  });
});

check("questions: answer in options, same-section distractors, no repeat", () => {
  const rng = seeded(7);
  let previous;
  for (let i = 0; i < 200; i++) {
    const q = buildPinyinQuestion({}, rng, previous);
    assert.notEqual(q.answer.id, previous);
    assert.ok(q.options.some((o) => o.id === q.answer.id));
    assert.equal(new Set(q.options.map((o) => o.id)).size, q.options.length);
    for (const option of q.options) assert.equal(option.section, q.answer.section);
    assert.equal(q.options.length, q.answer.section === "tones" ? 5 : 4);
    previous = q.answer.id;
  }
});

check("questions favour unmastered tiles", () => {
  const progress = {};
  for (const item of PINYIN_ITEMS) {
    if (item.id !== "final:ong") {
      progress[item.id] = { correct: PINYIN_MASTERY_TARGET, attempts: PINYIN_MASTERY_TARGET };
    }
  }
  const rng = seeded(11);
  let ong = 0;
  for (let i = 0; i < 200; i++) {
    if (buildPinyinQuestion(progress, rng).answer.id === "final:ong") ong++;
  }
  assert.ok(ong > 100, `expected ong to dominate, got ${ong}/200`);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
