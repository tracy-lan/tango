# Tango (standalone)

Live: https://tango-lac.vercel.app

Tango, vocabulary flashcard app with spaced repetition — standalone
web version, deployable to Vercel (or any static host) without Muse.
Two learning directions, with a 中文 / 日本語 UI language setting
(default 中文， synced with the account):

- **Learn Japanese** (for Chinese speakers): five JLPT books
  (N5 807 / N4 757 / N3 1,818 / N2 3,214 / N1 4,058 words), card front
  kana + romaji, back kanji, pitch accent, Chinese meaning, example,
  original pronunciation recordings streamed lazily from the source
  deck's CDN.
- **Learn Chinese** (for Japanese speakers, reverse direction):
  New HSK 1–6 books (300 / 204 / 507 / 1,015 / 1,631 / 1,809 entries,
  HSK 3.0 2025 syllabus, sense entries included), card front
  hanzi + pinyin, back Japanese meaning (HSK 1–3 also a Chinese
  example with Japanese translation; HSK 4–6 are meaning-only),
  human pronunciation recordings streamed from CDN. Spelling
  practice accepts hanzi or pinyin (tone marks optional).

Both directions share 开始学习 / 复习 / 拼写练习 / 已学词汇 / 错词本 / 收藏
（学習を始める / 復習 / スペリング練習 / 学習済み単語 / 苦手単語帳）,
memory-curve grading, daily genuinely-new-word goal, per-book
progress, and pages 首页 / 复习 / 拼写练习 / 词典 / 个人资料与设置
(desktop left sidebar with the user profile card pinned to its
bottom, mobile floating bottom tabs 首页/复习/拼写/词典/我的； 已学词汇
is a home-page entry card next to 复习/错词本， not a tab; Figma design 2026-12-14: blue
#779be7 hero + card back, orange book cover, 単 logo; home stat
cards + weekly progress; no separate stats page), settings as
Figma-style rows (label + current value + chevron; clicking a row
slides its options open, one at a time: language /
new-words + cards goals / sounds / tone colours /
card-front display checkboxes for the current book's direction only
— kana/romaji/speaker for Japanese, hanzi/pinyin/speaker for
Chinese, both persisted; card back always
complete; light/dark is the dedicated header toggle, not a settings
row; there is no card timer — cards flip only on tap), 3D flip cards
(600ms, white front / blue back, content fits the card with no
internal scrollbar), grading sound effects, 思源黑体
(Source Han Sans SC via Noto Sans SC) for Chinese text, and
源ノ角ゴシック (Source Han Sans JP via the Fontsource Noto Sans JP
subset package on jsDelivr) for Japanese UI and JLPT vocabulary.
词典 (dictionary) searches only within the bundled JLPT + HSK books
(~16k words; catalogs lazy-load on first open): kana/kanji/romaji/
Chinese meaning and hanzi/pinyin (tone-insensitive)/Japanese meaning,
hiragana/katakana interchangeable, exact > prefix > contains ranking,
全部/JLPT/HSK filter, book + study-status badges, real pronunciation
audio. Tapping a result opens a separate dictionary detail page:
headword/reading/meaning, POS, pitch accent or tone, study status,
favourite star; Japanese verbs show 自动词/他动词 prominently plus a
conjugation table （辞書/ます/て/た/ない/ば/意志/可能/受身/使役， derived
from the POS verb class in `src/conjugation.ts`), adjectives their
forms; examples are the deck example, the same headword's examples
from other books, and clearly-labelled template practice sentences
built from the conjugated forms. Back preserves the search.
开始学习 opens a start sheet with 今日学习计划 (daily goal) vs
无限模式 (no cap: due reviews interleaved with every not-yet-studied
word in the book, until the whole book is studied; exit anytime,
progress saved per card). Both modes interleave due reviews with new
words (review, new, review, new… — `src/sessionQueue.ts`), so new
vocabulary is always introduced while any is available; 不认识
reoccurs after 3 cards and 模糊 after 8 (max twice per session).
拼写练习 opens a setup sheet first: source pool （已学词 / 待复习 /
错词本 / 收藏 / 今日新词 / 当前词书全部， with counts), session size
(5/10/20/30/50/全部）, shuffle toggle, and optional hand-picking
(searchable checklist, select-shown/clear; count caps how many of
the picks test) — `src/spellingSetup.ts`, tested by
`scripts/test-spelling-setup.mjs`. Favourites pools can span books;
each word is tested in its own direction. Interaction feel is
tactile/game-like (chunky bottom-edge buttons that compress on
press, spring overshoot easing, progress shine, streak-flame pulse,
tab-icon bounce, hero-book wiggle; reduced-motion respected) in
the existing Figma palette — inspiration only, no third-party
assets.
拼音 (pinyin chart, Chinese direction only — nav entry and home card
appear while an HSK book is current): centred header, big chunky
开始学拼音 button, then 声调 (mā má mǎ mà ma), 声母 (23 initials) and
韵母 (24 finals) tile sections; tapping a tile plays its cmn syllable
recording (TTS fallback), and each tile carries a mastery bar.
开始学拼音 runs a 10-question hear-and-choose round (same-section
distractors, weighted toward unmastered tiles) whose answers fill
the bars — 5 correct masters a tile. Progress persists per tile in
the synced store (`src/pinyin.ts`, tested by
`scripts/test-pinyin.mjs`).
收藏 (favourites): a clickable star on the study card (front and
back), dictionary rows, and 复习/已学词汇/错词本 list rows fills gold
(#f5c518) with a pop animation; favourites persist per book+word in
the synced store (guests: localStorage) and collect under the 收藏
tab next to 已学词汇/错词本, with count, search, book badges, and
audio.

## How it differs from the Muse version

The Muse version stores progress server-side (SQLite via
`@hatch/space-sdk`). This version is a static single-page app: the
same action logic runs in the browser (`src/api.ts`) and progress,
settings, and study days persist in **localStorage** on each device.

Optionally, signing in with **GitHub or Discord** (Supabase Auth, no
email/password login) syncs that same data to the account, so phone
and webpage share one progress. Signed out — or in a build without
the Supabase env vars below — the app is purely local exactly as
before, and clearing site data resets that device's copy. See
"Login + synced progress" for setup.

## Word data

- JLPT: egg rolls JLPT 一万词 deck
  (https://github.com/5mdld/anki-jlpt-decks), CC BY-NC 4.0 —
  non-commercial use, attribution required. Audio streams from that
  repo via jsDelivr/GitHub raw at runtime; none is redistributed here.
- New HSK 1–6: word list from krmanik/HSK-3.0-words-list
  (https://github.com/krmanik/HSK-3.0-words-list, the submodule of
  krmanik/Anki-xiehanzi https://github.com/krmanik/Anki-xiehanzi),
  "New HSK (2025)" Anki xiehanzi lists — HSK 3.0 (2025 syllabus)
  hanzi, pinyin, part of speech, with CC-CEDICT English definitions
  as the gloss source. The word list and CC-CEDICT are CC BY-SA 4.0
  (that repo's License.md; Anki-xiehanzi code itself is MIT/GPL-3.0).
  No complete open-licensed HSK dataset with Japanese meanings
  exists, so the Japanese glosses in `src/data/hsk{1..6}.ts` were
  authored for Tango from the CC-CEDICT definitions
  (sense-disambiguated by pinyin/POS, including false-friend and
  particle/measure-word handling; HSK 1–3 glosses/examples were
  originally seeded and cross-checked against Hanbi Japanese
  meanings, https://hanbi.apps.air.build/data/, CC BY-SA 4.0, with
  example sentences from itsyujay/hsk3-vocabulary, CC BY 4.0). The
  resulting Japanese gloss/example data is therefore
  **CC BY-SA 4.0**; regenerate with `scripts/build_hsk_data.py`
  (HSK 1–3 keep their previous entry order/ids so saved progress
  carries over; new sense entries are appended). Not affiliated
  with CLEC. Chinese pronunciation uses human recordings from
  hugolpz/audio-cmn (https://github.com/hugolpz/audio-cmn),
  CC BY-SA 4.0 — whole-word HSK recordings by Yue Tan,
  single-syllable recordings by Chen Wang — streamed via
  jsDelivr/GitHub raw at runtime (whole word first, then
  syllable-by-syllable from pinyin, then zh-CN TTS; example
  sentences stay TTS). None is redistributed here.

## Develop

```sh
bun install
bun run build     # -> dist/ (static files)
bun run dev       # rebuild on change; serve dist/ with any static server
bun run typecheck
bun scripts/check-data.mjs   # catalog sizes vs src/api.ts
```

## Login + synced progress (Supabase)

Login is GitHub/Discord OAuth only. Each user's whole store
(progress, settings, study days) is mirrored to one row in
`public.user_state`, protected by row-level security so users can
only read/write their own row. localStorage remains the on-device
cache: the app works offline and signed out, uploads are debounced
after each change, and on sign-in the newer copy (device vs cloud,
by timestamp) wins — first sign-in imports the device's existing
progress into the account.

One-time setup:

1. Create a free project at https://supabase.com/dashboard. Note the
   project ref (the subdomain of the project URL).
2. Create the table: dashboard → SQL Editor → New query → paste
   [`supabase/schema.sql`](supabase/schema.sql) → Run.
3. Enable the providers: dashboard → Authentication → Providers.
   - **Discord**: Discord Developer Portal
     (https://discord.com/developers/applications) → New
     Application → OAuth2. Add redirect:
     `https://<project-ref>.supabase.co/auth/v1/callback`.
     Copy the Client ID and Client Secret (OAuth2 → Client
     Information; reset the secret if it is not shown) into the
     Supabase Discord provider and enable it. Supabase requests
     the default `identify` and `email` scopes — no extra scopes
     or bot permissions are needed.
   - **GitHub**: GitHub → Settings → Developer settings → OAuth
     Apps → New OAuth App. Authorization callback URL:
     `https://<project-ref>.supabase.co/auth/v1/callback`.
     Paste the client ID/secret into the Supabase GitHub provider
     and enable it.
4. Allow the app's own URLs to receive the login redirect:
   dashboard → Authentication → URL Configuration.
   - Site URL: `https://tango-lac.vercel.app`
   - Redirect URLs: `https://tango-lac.vercel.app/**` and, for
     local development, `http://localhost:3000/**` (adjust the port
     to whatever static server you use).
5. Give the build its keys. Dashboard → Project Settings → API:
   copy the Project URL and the `anon` public key (never the
   `service_role` key — the anon key is safe in the browser because
   RLS guards the data).
   - On Vercel: Project → Settings → Environment Variables →
     `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`, then
     **redeploy** (the values are baked in at build time by
     `build.mjs`).
   - Locally: copy `.env.example` to `.env` and fill in the same
     two values; `bun run build` picks them up.

Without those two env vars the build is local-only: the 登录 button
still shows, but the GitHub/Discord buttons are disabled with a note
that sync is not configured.

## Deploy to Vercel

No env vars needed for the local-only version (add the two Supabase
vars above for login/sync). `vercel.json` already sets
install/build/output.

Option A — Git integration (recommended):
1. Push this folder to a GitHub repo (or a subfolder of one).
2. Vercel dashboard → Add New → Project → import the repo.
3. If it's a subfolder, set Root Directory to that folder.
4. Framework preset: Other. Build/output come from `vercel.json`
   (`bun install`, `bun run build`, output `dist`).
5. Deploy. Every push to the production branch redeploys.

Option B — CLI:
```sh
bun add -g vercel   # or: npm i -g vercel
vercel              # first run links/creates the project
vercel --prod
```

The result is a public URL (e.g. `https://tango-<name>.vercel.app`)
anyone can open; signed-out visitors get local progress, signed-in
users get their synced progress.
