# Data Plan

## Vocabulary source (imported 2026-12-11)

- User-supplied repository: https://github.com/5mdld/anki-jlpt-decks
  (egg rolls JLPT N1–N5 一万词 Anki deck, CC BY-NC 4.0, by egg rolls).
- Word data taken from `deck-source/notes.csv` in that repo
  (https://raw.githubusercontent.com/5mdld/anki-jlpt-decks/main/deck-source/notes.csv),
  N3 subset only: 1818 words （高频 380 / 中频 705 / 低频 733), ordered
  高频 → 中频 → 低频, then by the source Sort field (JPDB frequency rank).
- Fields used: VocabKanji, VocabPitch, VocabPoS, VocabFurigana (reading;
  for katakana loanwords this field holds etymology, so the word itself is
  the reading), VocabDefSC (simplified Chinese), VocabPlus (appended to the
  meaning when present), SentKanji1 / SentDefSC1 (first example sentence),
  VocabAudio / SentAudio1 (recording filenames). HTML and Anki furigana
  bracket markup stripped; romaji generated from the kana reading.
- Generated catalog committed at `server/src/n3words.ts`; the
  `importN3Deck` action imports it once into the database, preserving
  progress for starter words matching by kanji+kana. 20 new words unlock
  per day; the rest stay queued.

## Audio (lazy, per session)

- Original recordings live in the repo at `deck-source/medias/*.mp3`
  (all 1818 N3 words and their example sentences have one). They are not
  bundled. The client fetches only the current session's word recordings
  in the background (example audio as each card becomes current) via
  https://cdn.jsdelivr.net/gh/5mdld/anki-jlpt-decks@main/deck-source/medias/
  with https://raw.githubusercontent.com/5mdld/anki-jlpt-decks/main/deck-source/medias/
  as fallback, caches them in the browser Cache Storage API, and falls
  back to Japanese text-to-speech if a recording cannot load.
- Attribution shown on the home footer: 词库来源 egg rolls JLPT 一万词
  (CC BY-NC 4.0), content adapted, linking to the repository.

## User data

- Spaced-repetition progress and per-day study stats are user-generated
  in the artifact database; study-day history predates the import and is
  preserved across it.
- Daily quota (2026-12-11): 20 genuinely new words per day. Grading a
  单词初记 word 不认识/模糊/认识 counts toward the quota (`quota_day`);
  完全记得 means already known — skipped (`skipped_day`), does not count,
  and a replacement unlocks immediately (next in frequency order, audio
  preloaded on draw). Words graded before the quota existed are
  classified once; if a whole day's batch was already graded
  认识/完全记得, a fresh batch unlocks that day.
- Settings (2026-12-11): daily new-word goal (5/10/15/20/30/40/50, default
  20) and reveal countdown (关闭/3/5/8/10 秒， default 5) are persisted
  server-side in the `settings` table. Changing the goal applies today:
  raising it unlocks more new words immediately; lowering it re-queues
  ungraded pending words beyond today's need and never touches words
  already studied (today counts as complete if they meet the new goal).
  Countdown off means the card front stays until tapped, with no ring.
- Flip, auto-play, appearance (2026-12-11): revealing a card (tap or
  countdown) plays a true 3D flip (front/back faces, ~0.55s) and then
  auto-plays the word's original recording once (never the example;
  TTS fallback, silent if autoplay is blocked). Advancing to the next
  card resets to the front instantly. Settings gain 外观 浅色/深色
  (default 浅色）, persisted server-side in `settings.appearance`; one
  token set per mode colours the page, home, start sheet, card faces,
  grading bar and settings together (dark card is a dark surface, not
  white on black).
- Card-back and grading-bar polish (2026-12-11): the example block is one
  centred column (例句 label with its speaker, sentence, translation
  directly beneath, divider above), aligned with the rest of the back.
  The four grading segments are tinted by default (pink/amber/green/blue,
  deeper in dark mode) with a bordered, shadowed pill container and
  stronger fill on press; generous padding sits below the bar and its
  interval hints. Grading by tap or swipe triggers a short
  navigator.vibrate pulse where supported (double pulse for 不认识）,
  silently skipped where unsupported (e.g. iOS Safari).
- Grading-bar revert to reference photo (2026-12-11): the segmented
  bar is back to the example image's unified light-grey pill — no
  border, no tinted segment backgrounds, muted grey-navy labels and
  hints, hairline gaps between segments. Colour appears only while a
  segment is pressed (or swiped toward): pale tint, coloured bold
  label, and a bold 3px coloured outline (red 不认识 / amber 模糊 /
  green 认识 / blue 完全记得）, then it advances. Page background is
  lighter (near-white pale grey) and the white card carries a soft
  drop shadow so it lifts off the background, as in the reference;
  home panels get a lighter version of the same shadow. Dark mode
  follows the same principle with a unified dark-grey pill. Bottom
  padding, centred example block, flip, auto-play, countdown and
  vibration unchanged.
- Flip feel and card-back size (2026-12-11): the flip eases out over
  ~0.62s (cubic-bezier(0.22, 0.61, 0.21, 1)) instead of stopping
  stiffly, and everything belonging to the card — shuffle icon,
  speaker icon, 新词/复习·频率 chip, countdown ring — lives inside the
  flipping faces (front carries chip + icons, back carries its own
  shuffle/speaker), so nothing floats static while the card rotates;
  icon taps stop propagation and never flip the card. The card
  container is invisible: faces have no border, and the container has
  no focus/active outline and no tap-highlight rectangle — the card is
  defined only by its surface colour and soft shadow in both modes.
  The card back shrinks to reading size (kanji heading max 46px,
  kana/romaji/pitch 16px, meaning 18px, example 15px, translation
  14px) with tighter gaps and wider internal padding, so it no longer
  feels crammed; very long entries scroll inside the card.
- Card-back chip/icon bleed fix (2026-12-11): on iOS Safari the front
  face's chip and corner icons bled through mirrored onto the back,
  overlapping the back's icons, despite backface-visibility on the
  faces. Fix: backface-visibility (with -webkit- prefix) on every face
  descendant, each face lifted translateZ(1px) in its own orientation,
  and face visibility swapped at the flip midpoint (0.31s of the 0.62s
  flip; instant on card reset and under reduced motion), so the turned
  face is not rendered at all. Both faces now carry the single top
  chip （新词/复习 · N3 高频/中频/低频） with one shuffle and one speaker
  icon; the duplicate 名 / N3 高频 chip row under the kana line is
  removed and part of speech folds into the kana/romaji line as plain
  text.
- Flip mechanics from user's reference sample (2026-12-11): outer card
  perspective 1200px, border 0, padding 0, background none, cursor
  pointer; inner wrapper relative 100%x100%, preserve-3d, transition
  transform .7s cubic-bezier(.4,.2,.2,1); .flipped on the outer card
  rotates the inner rotateY(180deg); faces absolute inset 0, current
  32px radius, backface-visibility hidden (+ -webkit-), shadow
  0 12px 30px adapted per theme; back face rotateY(180deg). Tango's
  colours/content/layout kept (no sample navy/yellow or demo text).
  Tap toggles front/back; countdown zero flips to back; grading
  advances to the next card's front instantly (no reverse flip).
  Icons/chip/countdown ring stay inside the faces; iOS Safari fixes
  kept (descendant backface-visibility, translateZ(1px), visibility
  swap at the 0.35s midpoint). Word recording auto-plays after the
  .7s flip completes. No outline/tap highlight on tap.
- Card thickness and book-progress dashboard (2026-12-11): the card
  faces sit a real 12px apart (front/back translateZ ±6px) joined by
  left/right edge strips (gradient card-stock edge, inset for the 32px
  corner radius, double-sided), so mid-flip the card shows its edge
  instead of disappearing to a hairline; flip timing, visibility swap
  at the midpoint, icons/chip inside faces and auto-play unchanged.
  The home dashboard's calendar/activity grid is removed; in its place
  the panel shows the vocabulary book currently being studied (JLPT N3
  单词书， egg rolls JLPT 一万词 N3 词库， with a book-cover tile) and how
  many words have been gone through so far （已学过 = 强化复习 + 轻松回顾
  + 完全记得， i.e. graded at least once) out of the 1818 total, with a
  progress bar, percentage, not-yet-studied count, the frequency tier
  reached （高频/中频/低频 from the pending new words or furthest learned
  word) and mastered count; today's stats （今日新学/跳过已认识/今日记忆/
  今日时长） move to a four-cell row under it. The server still returns
  the activity array; the client no longer renders it.
- No shadow while flipping (2026-12-11): each face's box-shadow rotated
  with it mid-flip and showed edge-on as two lines either side of the
  turning card. The shadow now lives on .card-face in theme.css and is
  removed instantly for exactly the 0.7s flip window (.study-card.flipping,
  tracked in App.tsx from revealed changes that are not instant resets),
  then fades back in over 0.3s once the card settles. At rest the soft
  shadow is unchanged in both appearances; instant resets, grading
  mid-flip and reduced motion keep the shadow throughout.
- Vocabulary books + dashboard declutter (2026-12-11): all five JLPT
  levels from the same source repo
  (https://github.com/5mdld/anki-jlpt-decks, deck-source/notes.csv,
  CC BY-NC 4.0) are now switchable books — N5 807 / N4 757 / N3 1818 /
  N2 3214 / N1 4058 words. N5/N4/N2/N1 catalogs were generated from
  notes.csv with the same field mapping as N3 (romaji generator
  validated to reproduce all 1818 N3 romaji exactly) into
  server/src/jlptbooks.ts; N5/N4 have no frequency tiers in the source
  (freq null). `words.book` + `settings.current_book` (migration 0007,
  default N3); each book imports lazily on first selection with fresh
  word ids, so N3 ids/progress never move. Partitions, daily quota and
  progress are per book. Dashboard: 回想速记 removed; book panel keeps
  only cover, title, 已学过 x/y, percentage, progress bar and a 换词书
  button opening the book picker (each book's size + progress, current
  marked); the egg rolls subtitle, 还没学/已学到 tier/完全记得 line,
  跳过已认识 stat, DONE/WAIT tag, date and footer lines are removed —
  the CC BY-NC attribution moved into the book picker.
- Focused front page + thinner card + card-back lines (2026-12-11): the
  red count badges on the home partition buttons are removed. The front
  page now leads with one large blue 开始背词 button (straight into
  today's 单词初记 new words, falling back to 复习/轻松回顾 once today's
  new words are done) and a 复习 button for trouble words （不认识/模糊 in
  强化复习 plus due reviews, also straight into the cards); 轻松回顾 and
  完全记得 remain as smaller buttons that open via the 今日学习计划
  sheet / mastered list as before. Card thickness reduced 12px -> 8px
  (--card-thickness, both appearances); edge strips, .7s flip and
  shadow-hidden-mid-flip unchanged, so the turn stays clearly visible.
  Card back: pronunciation (kana + romaji) on its own line, pitch
  accent （音调） and part of speech （自动词/他动词 etc.) on a separate
  smaller muted line below it.
- Blue play icon + renamed lists (2026-12-11): the 开始背词 play icon
  is now a blue (accent) circle with a white play glyph; the button
  itself stays white. 轻松回顾 is renamed 学过的词 and no longer opens
  flashcards — it lists every word studied in the current book
  （复习中 = learning, 记忆中 = review, 已掌握 = mastered), searchable
  and filterable by status, each row with pronunciation playback.
  完全记得 is renamed 已掌握 everywhere it is shown (home button, list
  title, grading segment, settings and session-summary copy); the
  internal state/grade names are unchanged. Review-state cards are
  still reachable through 复习 (due) and the 开始背词 fallback
  （记忆回顾）, so the memory curve is untouched.
- Chinese font (2026-12-11): all Chinese UI text uses 思源黑体
  (Source Han Sans SC), loaded from Google Fonts as Noto Sans SC
  (same family) weights 400/500/600/700 via a CSS @import in
  client/src/theme.css; a locally installed Source Han Sans SC wins
  via the font stack. Japanese words keep the .jp-serif stack.
