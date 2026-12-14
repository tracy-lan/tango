// Verify catalog sizes match BOOK_SIZES in src/api.ts and HSK entries
// are complete. Usage: bun scripts/check-data.mjs
import { readFileSync } from "node:fs";
import { N3_WORDS } from "../src/data/n3words.ts";
import { N5_WORDS, N4_WORDS, N2_WORDS, N1_WORDS } from "../src/data/jlptbooks.ts";
import { HSK1_WORDS } from "../src/data/hsk1.ts";
import { HSK2_WORDS } from "../src/data/hsk2.ts";
import { HSK3_WORDS } from "../src/data/hsk3.ts";
import { HSK4_WORDS } from "../src/data/hsk4.ts";
import { HSK5_WORDS } from "../src/data/hsk5.ts";
import { HSK6_WORDS } from "../src/data/hsk6.ts";

const catalogs = {
  N5: N5_WORDS, N4: N4_WORDS, N3: N3_WORDS, N2: N2_WORDS, N1: N1_WORDS,
  HSK1: HSK1_WORDS, HSK2: HSK2_WORDS, HSK3: HSK3_WORDS,
  HSK4: HSK4_WORDS, HSK5: HSK5_WORDS, HSK6: HSK6_WORDS,
};
const api = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");
let failed = false;
for (const [book, words] of Object.entries(catalogs)) {
  const match = api.match(new RegExp(`\\b${book}: (\\d+),`));
  const declared = match ? Number(match[1]) : null;
  const ok = declared === words.length;
  if (!ok) failed = true;
  console.log(`${book}: catalog=${words.length} BOOK_SIZES=${declared} ${ok ? "OK" : "MISMATCH"}`);
}
for (const [book, words] of Object.entries(catalogs)) {
  if (!book.startsWith("HSK")) continue;
  const level = Number(book.slice(3));
  words.forEach((w, i) => {
    const [hanzi, pinyin, plain, , ja, exampleZh, exampleJa] = w;
    // HSK 4-6 are meaning-only: example fields may be empty.
    const exampleOk = level >= 4 || (exampleZh && exampleJa);
    if (!hanzi || !pinyin || !plain || !ja || !exampleOk) {
      failed = true;
      console.log(`${book}[${i}] incomplete:`, w);
    }
  });
}
if (failed) process.exit(1);
console.log("data check OK");
