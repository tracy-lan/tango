# Tango

**Tango, Japanese JLPT vocabulary flashcard app with spaced repetition.**

Tango is a mobile-first flashcard app for studying Japanese vocabulary. It
ships with all five JLPT books from the egg rolls JLPT deck — **N5 (807
words), N4 (757), N3 (1,818), N2 (3,214), and N1 (4,058)** — ordered
high-frequency first （高频 / 中频 / 低频）. Each word has kanji, kana,
romaji, pitch accent, part of speech, a simplified-Chinese meaning, an
example sentence with translation, and the deck's original pronunciation
recordings for both the word and the example.

## Home screen

- The dashboard shows the vocabulary book you're currently studying and how
  far through it you are （已学过 X / total, with a progress bar), plus
  today's stats （今日新学 / 今日记忆 / 今日时长）.
- **换词书** opens a book picker listing all five books with your progress
  in each. Switching imports that book on first use; every book keeps its
  own progress, partitions, and daily quota, so switching back resumes
  exactly where you left off.
- **开始背词** — the large button that goes straight into today's new
  words.
- **复习** — flashcards for the words you've been having trouble with
  （不认识 / 模糊 and due reviews).
- **拼写练习** — spelling practice: you're shown the Chinese meaning and
  type the Japanese word on an underline input on the card itself. A
  correct answer is judged as you type (kanji or kana both accepted,
  hiragana/katakana interchangeable) and flips the card straight to the
  analysis page with a success chime; a wrong attempt shakes and reddens
  the input so you can retry in place. **提示** (first kana) and **跳过**
  sit below the typing area — skipping flips to the correct answer, and
  skipped or missed words come back once more at the end of the round.
  Spelling counts toward 今日时长 only; it doesn't affect the memory
  curve or the daily goal.
- **已学词** — a plain list of everything you've studied in the current
  book (no flashcards), with each word's status （复习中 / 记忆中 / 已掌握）,
  status filters (including 已掌握）, search, and pronunciation playback.
- **错词本** — the words you've graded 不认识 / 模糊， sorted by total
  error count, each showing how many times you missed it each way.

## How studying works

- Words move through partitions on a memory curve: new words unlocked for
  today, due or missed words for review, words on longer intervals, and
  **已掌握** (mastered) words, which leave the rotation for good.
- A card first shows only the kana (with romaji) so you recall the word
  before seeing the answer. After a configurable countdown (default
  5 seconds) or a tap, the card flips in 3D — it has visible thickness, so
  you see its edge turn over — to reveal the kanji, pronunciation, pitch
  accent, part of speech （自动词 / 他动词 etc.), meaning, and example
  sentence. The word's original recording auto-plays after the flip.
- Grade each card with **不认识 / 模糊 / 认识 / 已掌握** (or swipe
  left/right), each with its own short sound effect. 不认识 brings the
  word back later in the same session and the next day, 模糊 schedules it
  about a day out, 认识 pushes it to increasing 3/7/14/30-day intervals,
  and 已掌握 retires it.
- **Daily goal of genuinely new words** (default 20): if a new word turns
  out to be one you already know, marking it 已掌握 doesn't count toward
  the goal — a replacement new word is drawn automatically.
- Pronunciation audio is **lazy-loaded**: only the current session's
  recordings are fetched (from the source deck's repository via CDN, with a
  GitHub raw fallback), cached in the browser, with text-to-speech as a
  fallback if a recording can't load. No audio files are bundled here.

## Settings

Saved server-side:

- Daily new-word goal: 5 / 10 / 15 / 20 / 30 / 40 / 50 (default 20)
- Reveal countdown: off / 3 / 5 / 8 / 10 seconds (default 5)
- Appearance: 浅色 (light, default) / 深色 (dark)

## Tech stack

- React 19 + TypeScript client (`client/`), Tailwind CSS 4; Chinese text
  is set in 思源黑体 (Source Han Sans, loaded as Noto Sans SC)
- TypeScript server actions (`server/src/actions.ts`) with Drizzle ORM over
  SQLite; schema in `server/src/schema.ts`, migrations in `drizzle/`
- Word catalogs are committed as data files — N3 in
  `server/src/n3words.ts`, N5/N4/N2/N1 in `server/src/jlptbooks.ts` — and
  imported into the database per book on first use
- Bun as package manager / bundler

## Running it

Tango was built as a [Muse](https://muse.ai) Space and currently
depends on Muse's `@hatch/space-sdk` runtime, which is not published
publicly:

- `client/src/api.ts`, `client/src/main.tsx`, and `client/src/App.tsx`
  import the action client, query client, and layout shell from
  `@hatch/space-sdk/client`
- `server/src/actions.ts` uses `defineAction` and `ctx.db()` from
  `@hatch/space-sdk`
- `client/build.mjs` bundles through `@hatch/space-sdk/build`
- `package.json` points the SDK dependency at a local Muse path
  (`file:/opt/hatch/...`), so `bun install` will not resolve it outside
  Muse

So the app does not yet run standalone from a plain clone. To self-host it,
the SDK surface is small and would need replacing: a tiny HTTP/RPC layer for
the actions (`getOverview`, `importN3Deck`, `selectBook`, `gradeWord`,
`updateSettings`, `recordStudy`), a SQLite-backed Drizzle `db` handle, a
standard React Query client, and a regular Bun/Vite client build. The study
logic, schema, migrations, and word data are all framework-agnostic.

Within Muse, the usual scripts apply:

```sh
bun install
bun run build      # builds server actions + client bundle
bun run typecheck
```

## Data and attribution

Word data, example sentences, and pronunciation recordings come from the
**egg rolls JLPT 一万词** deck:

- Source: https://github.com/5mdld/anki-jlpt-decks
- License: [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)
  (attribution required, non-commercial use)
- Tango uses all five JLPT levels (N5–N1), adapted: fields selected from
  `deck-source/notes.csv`, markup stripped, romaji generated from the kana
  reading. See `DATA-PLAN.md` for the full provenance notes.
- Audio is streamed from the source repository at runtime; it is not
  redistributed in this repo.

Because the vocabulary data is CC BY-NC 4.0, keep that in mind before using
this project commercially. No license has been chosen yet for the Tango
application code itself.
