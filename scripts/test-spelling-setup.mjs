// Logic tests for src/spellingSetup.ts — plain asserts, no framework.
// Run: bun scripts/test-spelling-setup.mjs
//      node scripts/test-spelling-setup.mjs

import assert from "node:assert/strict";
import {
  SPELLING_COUNT_OPTIONS,
  SPELLING_POOL_KINDS,
  eligibleSpellingWords,
  filterSpellingWords,
  resolveSpellingQueue,
  spellingSessionSize,
  spellingWordKey,
} from "../src/spellingSetup.ts";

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

const word = (book, id, headword = `語${id}`, reading = `ご${id}`, meaning = `意思${id}`) => ({
  book,
  id,
  headword,
  reading,
  romanization: `go${id}`,
  meaning,
});
const pool = Array.from({ length: 60 }, (_, i) => word("N3", i + 1));
const keys = (words) => words.map(spellingWordKey);
// Deterministic rng (mulberry32) for shuffle checks.
const rng = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const base = { count: 20, shuffle: false, pickSpecific: false, selectedKeys: new Set() };

check("pool kinds + count options match the setup sheet", () => {
  assert.deepEqual(SPELLING_POOL_KINDS, [
    "studied", "due", "mistakes", "favourites", "new", "book",
  ]);
  assert.deepEqual([...SPELLING_COUNT_OPTIONS], [5, 10, 20, 30, 50, "all"]);
});

check("count caps the queue; order preserved without shuffle", () => {
  for (const count of [5, 10, 20, 30, 50]) {
    const queue = resolveSpellingQueue(pool, { ...base, count });
    assert.equal(queue.length, count);
    assert.deepEqual(keys(queue), keys(pool.slice(0, count)));
  }
});

check("'all' tests the whole pool; small pool caps at pool size", () => {
  assert.equal(resolveSpellingQueue(pool, { ...base, count: "all" }).length, 60);
  assert.equal(resolveSpellingQueue(pool.slice(0, 3), { ...base, count: 20 }).length, 3);
  assert.equal(spellingSessionSize(3, { count: 20 }), 3);
  assert.equal(spellingSessionSize(60, { count: "all" }), 60);
  assert.equal(spellingSessionSize(0, { count: 20 }), 0);
});

check("shuffle permutes without dropping or duplicating", () => {
  const queue = resolveSpellingQueue(pool, { ...base, count: "all", shuffle: true }, rng(42));
  assert.equal(queue.length, 60);
  assert.deepEqual(new Set(keys(queue)), new Set(keys(pool)));
  assert.notDeepEqual(keys(queue), keys(pool));
  const capped = resolveSpellingQueue(pool, { ...base, count: 10, shuffle: true }, rng(7));
  assert.equal(new Set(keys(capped)).size, 10);
});

check("hand-picked words: only selected are eligible, pool order kept", () => {
  const selectedKeys = new Set(["N3:9", "N3:2", "N3:40"]);
  const selection = { ...base, pickSpecific: true, selectedKeys };
  assert.deepEqual(keys(eligibleSpellingWords(pool, selection)), ["N3:2", "N3:9", "N3:40"]);
  assert.deepEqual(keys(resolveSpellingQueue(pool, selection)), ["N3:2", "N3:9", "N3:40"]);
  assert.equal(spellingSessionSize(3, selection), 3);
});

check("hand-picked + count: count caps how many of the picks test", () => {
  const selectedKeys = new Set(keys(pool.slice(0, 30)));
  const queue = resolveSpellingQueue(pool, {
    count: 10, shuffle: false, pickSpecific: true, selectedKeys,
  });
  assert.deepEqual(keys(queue), keys(pool.slice(0, 10)));
});

check("pick mode with nothing selected cannot start", () => {
  const selection = { ...base, pickSpecific: true, selectedKeys: new Set() };
  assert.equal(eligibleSpellingWords(pool, selection).length, 0);
  assert.equal(spellingSessionSize(0, selection), 0);
  assert.deepEqual(resolveSpellingQueue(pool, selection), []);
});

check("stale selected keys (other pool) are ignored", () => {
  const selection = {
    ...base, pickSpecific: true, selectedKeys: new Set(["HSK1:1", "N3:5"]),
  };
  assert.deepEqual(keys(resolveSpellingQueue(pool, selection)), ["N3:5"]);
});

check("cross-book favourites keep distinct identities", () => {
  const mixed = [word("N3", 1), word("HSK1", 1), word("N3", 2)];
  const selection = {
    ...base, pickSpecific: true, selectedKeys: new Set(["HSK1:1"]),
  };
  assert.deepEqual(keys(resolveSpellingQueue(mixed, selection)), ["HSK1:1"]);
});

check("search matches headword/reading/romaji/meaning, kana-folded", () => {
  const words = [
    word("N3", 1, "思い出", "おもいで", "回忆"),
    word("N3", 2, "旅行", "りょこう", "旅行"),
    word("HSK1", 3, "你好", "nǐ hǎo", "こんにちは"),
  ];
  words[0].romanization = "omoide";
  assert.deepEqual(keys(filterSpellingWords(words, "思い")), ["N3:1"]);
  assert.deepEqual(keys(filterSpellingWords(words, "オモイデ")), ["N3:1"]);
  assert.deepEqual(keys(filterSpellingWords(words, "OMOI")), ["N3:1"]);
  assert.deepEqual(keys(filterSpellingWords(words, "回忆")), ["N3:1"]);
  assert.deepEqual(keys(filterSpellingWords(words, "你好")), ["HSK1:3"]);
  assert.equal(filterSpellingWords(words, "").length, 3);
  assert.equal(filterSpellingWords(words, "不存在").length, 0);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
