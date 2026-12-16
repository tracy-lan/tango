import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { OneScreen } from "./onescreen";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  BookMarked,
  Search,
  Clock,
  Flame,
  Moon,
  RotateCcw,
  Sun,
  Target,
  BookOpen,
  Check,
  ChevronRight,
  Hand,
  Home,
  Keyboard,
  Languages,
  Lightbulb,
  LogOut,
  NotebookPen,
  Settings,
  Shuffle,
  ListChecks,
  SkipForward,
  Star,
  User,
  Volume2,
  X,
} from "lucide-react";
import {
  api,
  bookDirection,
  normalizeCardFront,
  type ApiResponse,
  type Book,
  type CardFrontDisplay,
  type DictionaryScope,
} from "./api";
import { STRINGS, type Direction, type Strings, type UiLanguage } from "./i18n";
import { interleaveSession, requeueAfterGrade } from "./sessionQueue";
import {
  SPELLING_COUNT_OPTIONS,
  SPELLING_POOL_KINDS,
  eligibleSpellingWords,
  filterSpellingWords,
  resolveSpellingQueue,
  spellingSessionSize,
  spellingWordKey,
  type SpellingCount,
  type SpellingPoolKind,
} from "./spellingSetup";
import { adjectiveForms, conjugateVerb, parseVerb } from "./conjugation";
import { cmnSyllableStemUrls, cmnSyllableUrls, cmnWordUrls, hanziTones } from "./cmnAudio";
import {
  PINYIN_FINAL_ROWS,
  PINYIN_INITIAL_ROWS,
  PINYIN_ITEMS,
  PINYIN_TONES,
  applyPinyinResult,
  buildPinyinQuestion,
  pinyinMasteredCount,
  pinyinMastery,
  type PinyinItem,
  type PinyinProgress,
  type PinyinQuestion,
} from "./pinyin";
import {
  getAuthState,
  initAuth,
  signInWithProvider,
  signOut,
  subscribeAuth,
  updateProfile,
  type AuthState,
  type OAuthProvider,
} from "./sync";

type Overview = ApiResponse<typeof api, "getOverview">;
type Word = Overview["partitions"]["new"][number];
// "mixed" = 开始学习 start sheet （今日学习计划 / 无限模式 choice,
// reviews interleaved with new words); "unlimited" = whole-book deck.
type PartitionKey = "new" | "learning" | "review" | "mixed" | "unlimited";
type Grade = "unknown" | "fuzzy" | "known" | "mastered";
type Appearance = "light" | "dark";

const DAILY_GOAL_OPTIONS = [5, 10, 15, 20, 30, 40, 50] as const;
type DailyGoal = (typeof DAILY_GOAL_OPTIONS)[number];

// Partition titles in the current UI language. Words on the longer
// part of the memory curve (review) have no home button any more —
// the studied-words list covers them — but the start button still
// falls back to these cards once new/trouble words are done.
function partitionTitle(t: Strings, partition: PartitionKey): string {
  return partition === "new"
    ? t.partitionNew
    : partition === "learning"
      ? t.partitionLearning
      : partition === "mixed"
        ? t.modeToday
        : partition === "unlimited"
          ? t.modeUnlimited
          : t.partitionReview;
}

/** "JLPT N3 单词书" / "HSK 1 単語帳" in the current UI language. */
function bookTitle(t: Strings, book: Book): string {
  return bookDirection(book) === "zh"
    ? `HSK ${book.slice(3)} ${t.wordBook}`
    : `JLPT ${book} ${t.wordBook}`;
}
const bookExam = (book: Book) => (bookDirection(book) === "zh" ? "HSK" : "JLPT");
const bookLevel = (book: Book) => (bookDirection(book) === "zh" ? book.slice(3) : book);

/** Font class for a word in its own language: JLPT kana/kanji in
 * Source Han Sans JP, HSK hanzi in 思源黑体 — regardless of UI
 * language. Meanings/examples translations use the opposite. */
const wordFont = (direction: Direction) => (direction === "ja" ? "jp-text" : "zh-text");
const meaningFont = (direction: Direction) => (direction === "ja" ? "zh-text" : "jp-text");

function todayKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return `${m}' ${String(rest).padStart(2, "0")}"`;
}

function speak(text: string, lang: "ja-JP" | "zh-CN") {
  try {
    const synth = window.speechSynthesis;
    if (!synth) return;
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = lang;
    utter.rate = 0.85;
    const prefix = lang.slice(0, 2);
    const voice = synth.getVoices().find((v) => v.lang.toLowerCase().startsWith(prefix));
    if (voice) utter.voice = voice;
    synth.speak(utter);
  } catch {
    // Speech is a nicety; never let it break a study session.
  }
}
const speakJapanese = (text: string) => speak(text, "ja-JP");
const speakChinese = (text: string) => speak(text, "zh-CN");

/*
 * Original deck recordings, loaded lazily. Audio files live in the source
 * repo (5mdld/anki-jlpt-decks, deck-source/medias/) and are fetched on
 * demand through the jsDelivr CDN (GitHub raw as fallback) — never bundled
 * or preloaded for the whole N3 set. A study session preloads only its own
 * cards' word audio in the background; example audio loads as each card
 * becomes current. Loaded files are kept in the Cache Storage API (plus an
 * in-memory object-URL map) so repeats and later sessions play instantly.
 * If a recording is missing or fails, pronunciation falls back to Japanese
 * text-to-speech.
 */
const AUDIO_BASES = [
  "https://cdn.jsdelivr.net/gh/5mdld/anki-jlpt-decks@main/deck-source/medias/",
  "https://raw.githubusercontent.com/5mdld/anki-jlpt-decks/main/deck-source/medias/",
];
const AUDIO_CACHE = "jlpt-n3-audio-v1";
const audioObjectUrls = new Map<string, Promise<string | null>>();
// One reusable element for every recording. iOS Safari only lets an
// element play outside a tap if that same element was already played
// inside a user gesture, so primeRecordingAudio() unlocks this element
// on the first pointerdown; creating a fresh Audio() per word (as
// before) made the flip-triggered auto-play reject on the phone,
// and the rejection fell through to text-to-speech — a different voice
// from the deck's original recordings.
let recordingAudio: HTMLAudioElement | null = null;
let recordingUnlocked = false;

function getRecordingAudio(): HTMLAudioElement {
  if (!recordingAudio) {
    recordingAudio = new Audio();
    recordingAudio.preload = "auto";
  }
  return recordingAudio;
}

/** Unlock the shared recording element inside a user gesture. */
function primeRecordingAudio() {
  if (recordingUnlocked) return;
  try {
    const audio = getRecordingAudio();
    // A tiny silent WAV: playing it in the gesture marks the element
    // as user-activated, so later auto-play of real recordings (after
    // the flip, with no tap) is allowed instead of being blocked.
    audio.src =
      "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
    void audio
      .play()
      .then(() => {
        recordingUnlocked = true;
        audio.pause();
      })
      .catch(() => {
        // Still locked; the next gesture tries again.
      });
  } catch {
    // Audio is a nicety; never let it break a study session.
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", primeRecordingAudio, { passive: true });
  window.addEventListener("keydown", primeRecordingAudio);
  // Speaker buttons pulse while their audio plays (visual only).
  document.addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement | null)?.closest?.(".speaker-btn");
    if (!btn) return;
    btn.classList.remove("speaker-playing");
    void (btn as HTMLElement).offsetWidth;
    btn.classList.add("speaker-playing");
    window.setTimeout(() => btn.classList.remove("speaker-playing"), 950);
  });
}

function loadAudioUrls(urls: string[]): Promise<string | null> {
  const key = urls[0] ?? "";
  const existing = audioObjectUrls.get(key);
  if (existing) return existing;
  const promise = (async (): Promise<string | null> => {
    for (const url of urls) {
      try {
        if ("caches" in window) {
          const cache = await caches.open(AUDIO_CACHE);
          const hit = await cache.match(url);
          if (hit) return URL.createObjectURL(await hit.blob());
          const res = await fetch(url);
          if (!res.ok) continue;
          await cache.put(url, res.clone());
          return URL.createObjectURL(await res.blob());
        }
        const res = await fetch(url);
        if (!res.ok) continue;
        return URL.createObjectURL(await res.blob());
      } catch {
        // Try the next base, then fall back to text-to-speech.
      }
    }
    return null;
  })();
  audioObjectUrls.set(key, promise);
  // A failed load may succeed later (e.g. back online); don't cache failure.
  void promise.then((url) => {
    if (!url) audioObjectUrls.delete(key);
  });
  return promise;
}

function loadAudio(file: string): Promise<string | null> {
  return loadAudioUrls(AUDIO_BASES.map((base) => base + encodeURIComponent(file)));
}

/** Background-preload a session's audio files, a few at a time. */
function preloadAudio(files: (string | null | undefined)[]) {
  preloadAudioUrls(
    files.filter((f): f is string => Boolean(f)).map((f) => AUDIO_BASES.map((b) => b + encodeURIComponent(f))),
  );
}

function preloadAudioUrls(groups: string[][]) {
  const queue = groups.filter((g) => g[0] && !audioObjectUrls.has(g[0]));
  let index = 0;
  const worker = async () => {
    while (index < queue.length) {
      const group = queue[index];
      index += 1;
      if (group) await loadAudioUrls(group);
    }
  };
  for (let i = 0; i < Math.min(4, queue.length); i++) void worker();
}

/** Preload word recordings for a session, whichever direction it is. */
function preloadWordAudio(words: (Word | null | undefined)[]) {
  preloadAudioUrls(
    words
      .filter((w): w is Word => Boolean(w))
      .map((w) =>
        w.direction === "zh"
          ? cmnWordUrls(w.headword)
          : w.audioFile
            ? AUDIO_BASES.map((b) => b + encodeURIComponent(w.audioFile as string))
            : [],
      )
      .filter((g) => g.length > 0),
  );
}

type PlayResult = "played" | "blocked" | "failed";

/**
 * Play one recording from candidate URLs on the shared unlocked
 * element. Prefer the cached blob; if fetching it failed (offline, or
 * the host page blocks the fetch), stream straight from the CDN /
 * GitHub raw as the element's src — media playback is not subject to
 * the fetch CORS/CSP rules that can block loadAudioUrls. With
 * waitForEnd, resolves only once playback finishes (syllable chains).
 */
async function playAudioUrls(urls: string[], waitForEnd = false): Promise<PlayResult> {
  const blobUrl = await loadAudioUrls(urls);
  const candidates = [...(blobUrl ? [blobUrl] : []), ...urls];
  const audio = getRecordingAudio();
  for (const src of candidates) {
    try {
      audio.pause();
      audio.src = src;
      await audio.play();
      recordingUnlocked = true;
      // A recording is playing; make sure no TTS overlaps it.
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // Ignore.
      }
      if (waitForEnd) {
        await new Promise<void>((resolve) => {
          const done = () => {
            audio.removeEventListener("ended", done);
            audio.removeEventListener("error", done);
            resolve();
          };
          audio.addEventListener("ended", done);
          audio.addEventListener("error", done);
          // Never hang a syllable chain on a stuck element.
          setTimeout(done, 4000);
        });
      }
      return "played";
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        // Autoplay policy blocked this attempt (no gesture yet). Stay
        // silent rather than switching to the TTS voice; the speaker
        // button replays the original recording on tap.
        return "blocked";
      }
      // Load/playback error on this source: try the next one.
    }
  }
  return "failed";
}

async function playRecording(file: string | null, fallbackText: string) {
  if (file) {
    const result = await playAudioUrls(
      AUDIO_BASES.map((base) => base + encodeURIComponent(file)),
    );
    if (result !== "failed") return;
  }
  // Only when no recording source could play at all (e.g. the file is
  // genuinely missing) fall back to Japanese text-to-speech.
  speakJapanese(fallbackText);
}

// Bumped on every word-audio request so a syllable chain stops when
// the learner moves on or taps another speaker.
let wordAudioToken = 0;

async function playChineseWord(word: Word) {
  const token = ++wordAudioToken;
  // Whole-word human recording first (hugolpz/audio-cmn, CC BY-SA).
  const whole = await playAudioUrls(cmnWordUrls(word.headword));
  if (whole !== "failed" || token !== wordAudioToken) return;
  // No whole-word file: assemble it syllable by syllable from pinyin.
  const syllables = cmnSyllableUrls(word.reading, word.headword);
  if (syllables) {
    for (const urls of syllables) {
      if (token !== wordAudioToken) return;
      const result = await playAudioUrls(urls, true);
      if (result === "blocked") return;
      if (result === "failed") break;
      if (urls === syllables[syllables.length - 1]) return;
    }
  }
  if (token === wordAudioToken) speakChinese(word.headword);
}

function playWordAudio(word: Word) {
  if (word.direction === "zh") {
    void playChineseWord(word);
    return;
  }
  wordAudioToken += 1;
  void playRecording(word.audioFile, word.kana);
}

/** Pinyin tile: cmn syllable recording first, zh TTS fallback. */
async function playPinyinItem(item: PinyinItem) {
  wordAudioToken += 1;
  const result = await playAudioUrls(cmnSyllableStemUrls(item.audioStem));
  if (result === "failed") speakChinese(item.ttsHanzi);
}

function playExampleAudio(word: Word) {
  if (word.direction === "zh") {
    if (word.example) speakChinese(word.example);
    return;
  }
  void playRecording(word.exampleAudioFile, word.exampleJa);
}

/*
 * Short haptic pulse on grading, where the device supports it
 * (navigator.vibrate; iOS Safari does not expose it, so it simply
 * skips there). 不认识 gets a slightly stronger double pulse.
 */
function vibrateForGrade(grade: Grade) {
  try {
    if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
    navigator.vibrate(grade === "unknown" ? [35, 45, 35] : 25);
  } catch {
    // Haptics are a nicety; never let them break grading.
  }
}

/*
 * Short synthesized UI sounds (WebAudio, no audio files): a bright
 * two-note chime when a spelling answer is correct, and a distinct
 * soft tone per flashcard grade button. The context is created and
 * resumed inside user gestures (typing, tapping) so iOS allows it;
 * primeSound() on input focus makes the later correct-answer chime
 * instant. Volume is kept low so the tones sit under the word
 * recordings that follow them.
 */
let soundContext: AudioContext | null = null;

function primeSound() {
  try {
    if (!soundContext) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!Ctor) return;
      soundContext = new Ctor();
    }
    if (soundContext.state === "suspended") void soundContext.resume();
  } catch {
    // Sound is a nicety; never let it break a study session.
  }
}

function playTone(
  frequency: number,
  delaySeconds: number,
  durationSeconds: number,
  slideTo?: number,
) {
  try {
    primeSound();
    if (!soundContext) return;
    const ctx = soundContext;
    const start = ctx.currentTime + delaySeconds;
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(frequency, start);
    if (slideTo) {
      oscillator.frequency.exponentialRampToValueAtTime(slideTo, start + durationSeconds);
    }
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.14, start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + durationSeconds);
    oscillator.connect(gain).connect(ctx.destination);
    oscillator.start(start);
    oscillator.stop(start + durationSeconds + 0.05);
  } catch {
    // Ignore: a blocked audio context just means silence.
  }
}

/** 答对了： a cheerful rising ding-ding (B5 -> E6). */
let soundsEnabled = true;
function playCorrectSound() {
  if (!soundsEnabled) return;
  playTone(987.77, 0, 0.16);
  playTone(1318.51, 0.11, 0.34);
}

/** One soft tone per flashcard grade, matching its meaning. */
function playGradeSound(grade: Grade) {
  if (!soundsEnabled) return;
  if (grade === "unknown") {
    // Low, gently descending — not a buzzer.
    playTone(261.63, 0, 0.22, 196);
  } else if (grade === "fuzzy") {
    playTone(440, 0, 0.16);
  } else if (grade === "known") {
    playTone(659.25, 0, 0.14);
    playTone(880, 0.09, 0.24);
  } else {
    // 已掌握： a brighter three-note arpeggio.
    playTone(783.99, 0, 0.14);
    playTone(1046.5, 0.08, 0.16);
    playTone(1318.51, 0.16, 0.32);
  }
}

/** Completion celebration: a bright major arpeggio + sparkle. */
function playCelebrationSound() {
  if (!soundsEnabled) return;
  playTone(523.25, 0, 0.18);
  playTone(659.25, 0.1, 0.18);
  playTone(783.99, 0.2, 0.2);
  playTone(1046.5, 0.32, 0.42);
  playTone(1318.51, 0.46, 0.5);
  playTone(1567.98, 0.58, 0.6);
}

function FreqChip({ book, freq }: { book: string; freq: string | null }) {
  if (!freq) return null;
  return (
    <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs font-medium leading-4 text-[var(--dim)]">
      {book} {freq}
    </span>
  );
}

/*
 * Favourite star （收藏）: grey outline when off, filled gold when on,
 * with a pop animation on click. State is shared through a tiny
 * module-level cache so the front/back instances of the same card
 * (and any list row for the same word) always agree; the toggle
 * persists via api.toggleFavourite into the synced store and
 * invalidates the overview + favourites list.
 */
const favouriteCache = new Map<string, boolean>();
const favouriteListeners = new Set<() => void>();
function setFavouriteCached(key: string, value: boolean) {
  favouriteCache.set(key, value);
  for (const listener of favouriteListeners) listener();
}
function useFavourite(key: string, initial: boolean): boolean {
  const [value, setValue] = useState(() => favouriteCache.get(key) ?? initial);
  useEffect(() => {
    // A fresh initial (overview refetch / cloud sync) wins over cache.
    if (favouriteCache.get(key) !== initial) setFavouriteCached(key, initial);
    const listener = () => setValue(favouriteCache.get(key) ?? initial);
    favouriteListeners.add(listener);
    listener();
    return () => {
      favouriteListeners.delete(listener);
    };
  }, [key, initial]);
  return value;
}

function FavouriteButton({
  word,
  favourite,
  t,
  variant = "row",
  tabIndex,
  onToggled,
}: {
  word: Word;
  favourite: boolean;
  t: Strings;
  /** row: list/dictionary; cardFront: white face; cardBack: blue face. */
  variant?: "row" | "cardFront" | "cardBack";
  tabIndex?: number;
  /** Called after the pop, e.g. to drop the row from 收藏. */
  onToggled?: (next: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const key = `${word.book}:${word.id}`;
  const active = useFavourite(key, favourite);
  const [pop, setPop] = useState(0);
  const toggle = async () => {
    const next = !active;
    setFavouriteCached(key, next);
    setPop((n) => n + 1);
    try {
      const result = await api.toggleFavourite({ book: word.book, wordId: word.id });
      setFavouriteCached(key, result.favourite);
    } catch {
      setFavouriteCached(key, !next);
      return;
    }
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
    void queryClient.invalidateQueries({ queryKey: ["favourites"] });
    if (onToggled) window.setTimeout(() => onToggled(next), 340);
  };
  const offClass =
    variant === "cardBack"
      ? "bg-white/20 text-white/80 hover:text-white"
      : variant === "cardFront"
        ? "border border-[var(--border)] bg-[var(--surface)] text-[var(--faint)] hover:text-[#e0a800]"
        : "text-[var(--faint)] hover:bg-[var(--accent-tint)] hover:text-[#e0a800]";
  const sizeClass = "h-11 w-11"; // 44pt tap target in every variant
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={active ? t.unfavouriteAria(word.headword) : t.favouriteAria(word.headword)}
      tabIndex={tabIndex}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        void toggle();
      }}
      className={`fav-star flex ${sizeClass} shrink-0 items-center justify-center rounded-full transition-colors ${offClass}`}
    >
      <span key={pop} className={pop ? "fav-pop" : "inline-flex"}>
        <Star
          size={variant === "row" ? 20 : 22}
          aria-hidden="true"
          fill={active ? "#f5c518" : "none"}
          color={active ? "#e0a800" : "currentColor"}
          strokeWidth={2}
        />
      </span>
    </button>
  );
}

/** Empty state with guidance and a next action (never a dead end). */
function EmptyState({
  title,
  hint,
  primaryLabel,
  onPrimary,
  secondaryLabel,
  onSecondary,
}: {
  title: string;
  hint: string;
  primaryLabel: string;
  onPrimary: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}) {
  return (
    <section className="mt-10 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center shadow-[var(--panel-shadow)]">
      <h2 className="text-lg font-semibold tracking-tight text-[var(--ink-1)]">{title}</h2>
      <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-[var(--ink-2)]">{hint}</p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
        <button
          type="button"
          onClick={onPrimary}
          className="btn-3d flex h-12 items-center gap-2 rounded-full bg-[#779be7] px-6 font-bold text-white"
        >
          {primaryLabel}
          <ArrowRight size={17} aria-hidden="true" />
        </button>
        {secondaryLabel && onSecondary && (
          <button
            type="button"
            onClick={onSecondary}
            className="flex h-12 items-center rounded-full border border-[var(--border)] bg-[var(--surface)] px-6 font-semibold text-[var(--text-2)]"
          >
            {secondaryLabel}
          </button>
        )}
      </div>
    </section>
  );
}

/** Loading placeholder in the shape of word-list rows. */
function SkeletonRows({ label, rows = 5 }: { label: string; rows?: number }) {
  return (
    <div
      role="status"
      aria-label={label}
      aria-busy="true"
      className="mt-6 divide-y divide-[var(--border)] rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-6 shadow-[var(--panel-shadow)]"
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} aria-hidden="true" className="flex items-center gap-4 py-4">
          <div className="min-w-0 flex-1">
            <div className="skeleton h-5 w-1/3 rounded-full" />
            <div className="skeleton mt-2 h-4 w-2/3 rounded-full" />
          </div>
          <div className="skeleton h-11 w-11 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}

type View =
  | { kind: "home" }
  | { kind: "review" }
  | { kind: "me" }
  // `session` distinguishes one group from the next when 继续学习 on
  // the completion page opens another group in the same partition, so
  // the deck remounts with a fresh queue and fresh session stats.
  | { kind: "deck"; partition: PartitionKey; autoStart?: boolean; session?: number }
  // Word lists, no flashcards: everything studied so far, or the
  // 错词本 (words graded 不认识/模糊 most often, worst first).
  | { kind: "wordList"; list: "studied" | "mistakes" | "favourites" }
  // 拼写练习： see the Chinese meaning, type the Japanese word.
  | { kind: "spelling" }
  // 词典： search within the JLPT + HSK books only.
  | { kind: "dictionary" }
  // 拼音： tone/initial/final chart + listen-and-choose practice
  // (Chinese direction only; nav entry hidden for JLPT books).
  | { kind: "pinyin" };

/**
 * Never a blank page: if a view throws while rendering (or, in the
 * preview build, its lazy chunk fails to load), show the load-failed
 * message with a way back home / reload instead of unmounting the
 * whole app to an empty screen. Reset by key when the view changes.
 */
class ViewErrorBoundary extends Component<
  { t: Strings; onExit: () => void; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const { t, onExit } = this.props;
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-[var(--study-bg)] px-6 text-center text-[var(--text)]">
        <p className="text-lg font-semibold">{t.loadFail}</p>
        <button
          type="button"
          onClick={onExit}
          className="btn-3d h-12 w-full max-w-xs rounded-full bg-[#779be7] font-bold text-white"
        >
          {t.backHome}
        </button>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="h-12 w-full max-w-xs rounded-full bg-[var(--surface)] font-semibold text-[var(--text)] shadow-[var(--panel-shadow)]"
        >
          {t.reload}
        </button>
      </div>
    );
  }
}

export function App() {
  const [today] = useState(todayKey);
  const [view, setView] = useState<View>({ kind: "home" });
  const queryClient = useQueryClient();
  // GitHub/Discord login + cloud sync (src/sync.ts). Inert when the
  // build has no Supabase env: auth.configured is false and the app
  // behaves exactly like the purely local version.
  const [auth, setAuth] = useState<AuthState>(getAuthState);
  useEffect(() => {
    const unsubscribe = subscribeAuth(setAuth);
    initAuth(() => {
      // Cloud copy replaced the local store: refetch so every view
      // shows the synced progress/settings.
      void queryClient.invalidateQueries({ queryKey: ["overview"] });
    });
    return unsubscribe;
  }, [queryClient]);
  // Appearance (浅色/深色): saved server-side with the other settings;
  // a local override previews the switch instantly, and localStorage
  // remembers it so the loading screen already uses the right colours.
  const [themeOverride, setThemeOverride] = useState<Appearance | null>(null);
  const [cachedTheme] = useState<Appearance>(() => {
    try {
      return window.localStorage.getItem("tango-appearance") === "dark" ? "dark" : "light";
    } catch {
      return "light";
    }
  });
  const overview = useQuery({
    queryKey: ["overview", today],
    queryFn: () => api.getOverview({ today }),
  });
  // UI language （中文/日本語）: saved in synced settings; local override
  // previews the switch instantly, localStorage covers loading screen.
  const [langOverride, setLangOverride] = useState<UiLanguage | null>(null);
  const [cachedLang] = useState<UiLanguage>(() => {
    try {
      return window.localStorage.getItem("tango-language") === "ja" ? "ja" : "zh";
    } catch {
      return "zh";
    }
  });
  const lang: UiLanguage = langOverride ?? overview.data?.settings.language ?? cachedLang;
  const t = STRINGS[lang];
  useEffect(() => {
    try {
      window.localStorage.setItem("tango-language", lang);
    } catch {
      // Loading-screen nicety only.
    }
    document.documentElement.lang = lang === "ja" ? "ja" : "zh-CN";
  }, [lang]);

  const theme: Appearance = themeOverride ?? overview.data?.settings.appearance ?? cachedTheme;
  useEffect(() => {
    // Mirror onto <html> so the html/body background (theme.css) uses
    // the same --bg; otherwise short pages show a white band below
    // the content in dark mode.
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem("tango-appearance", theme);
    } catch {
      // Storage is only a loading-screen nicety.
    }
  }, [theme]);

  if (overview.isPending) {
    // Skeleton in the shape of the home screen (hero + stat cards),
    // not a spinner, so the layout does not jump when data lands.
    return (
      <div data-theme={theme} className="min-h-dvh bg-[var(--bg)]" role="status" aria-label={t.loading} aria-busy="true">
        <span className="sr-only">{t.loading}</span>
        <div aria-hidden="true" className="mx-auto w-full max-w-[1180px] px-6 pt-10">
          <div className="skeleton h-8 w-48 rounded-full" />
          <div className="skeleton mt-3 h-5 w-32 rounded-full" />
          <div className="skeleton mt-8 h-56 rounded-[28px]" />
          <div className="mt-6 grid grid-cols-2 gap-4 xl:grid-cols-4">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="skeleton h-32 rounded-3xl" />
            ))}
          </div>
        </div>
      </div>
    );
  }
  if (overview.error || !overview.data) {
    return (
      <div data-theme={theme} className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[var(--bg)] px-6 text-center text-[var(--text)]">
        <p className="text-lg font-semibold">{t.loadFail}</p>
        <button
          type="button"
          className="btn-3d flex h-12 items-center gap-2 rounded-full bg-[#779be7] px-6 font-bold text-white"
          onClick={() => overview.refetch()}
        >
          <RotateCcw size={17} aria-hidden="true" />
          {t.dictRetry}
        </button>
      </div>
    );
  }

  const data = overview.data;
  soundsEnabled = data.settings.sounds;

  // 继续学习 on the completion page: open the next group with the same
  // priority as 开始背词 on the home screen (pending new words, then
  // trouble words, then the longer-cycle reviews). Refetch first so the
  // choice uses the just-finished group's grades, not a stale snapshot
  // that would re-serve the same cards. Returns false when there is no
  // next group at all, so the completion page can say so.
  const continueLearning = async (currentSession: number): Promise<boolean> => {
    let fresh = data;
    try {
      const result = await overview.refetch();
      if (result.data) fresh = result.data;
    } catch {
      // Fall through with the latest snapshot we have.
    }
    // Next group is another mixed session (due reviews interleaved
    // with any remaining new words), never a review-only deck while
    // new words are still available.
    if (deckFor(fresh, "mixed").length === 0) return false;
    setView({
      kind: "deck",
      partition: "mixed",
      autoStart: true,
      session: currentSession + 1,
    });
    return true;
  };
  const canContinue = deckFor(data, "mixed").length > 0;

  return (
    <div data-theme={theme} className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      {view.kind === "deck" ? (
        <DeckView
          key={`${view.partition}-${view.autoStart ? "direct" : "sheet"}-${view.session ?? 0}`}
          partition={view.partition}
          autoStart={view.autoStart ?? false}
          data={data}
          today={today}
          t={t}
          lang={lang}
          onExit={() => setView({ kind: "home" })}
          onContinue={() => continueLearning(view.session ?? 0)}
          canContinue={canContinue}
          theme={theme}
          onThemeChange={setThemeOverride}
          onLanguageChange={setLangOverride}
        />
      ) : view.kind === "spelling" ? (
        <ViewErrorBoundary key="spelling" t={t} onExit={() => setView({ kind: "home" })}>
          <SpellingView data={data} today={today} t={t} onExit={() => setView({ kind: "home" })} />
        </ViewErrorBoundary>
      ) : (
        <>
          <Sidebar view={view} auth={auth} t={t} showPinyin={bookDirection(data.settings.currentBook) === "zh"} onOpen={(v) => setView(v)} />
          <div className="min-h-dvh bg-[var(--bg)] lg:ml-[248px]">
            {view.kind === "me" ? (
              <MeView data={data} today={today} auth={auth} t={t} lang={lang} theme={theme} onThemeChange={setThemeOverride} onLanguageChange={setLangOverride} />
            ) : view.kind === "review" ? (
              <ReviewView data={data} today={today} t={t} theme={theme} onThemeChange={setThemeOverride} onOpen={(v) => setView(v)} />
            ) : view.kind === "pinyin" ? (
              <PinyinView data={data} today={today} t={t} theme={theme} onThemeChange={setThemeOverride} />
            ) : view.kind === "dictionary" ? (
              <DictionaryView data={data} today={today} t={t} theme={theme} onThemeChange={setThemeOverride} onOpen={(v) => setView(v)} />
            ) : view.kind === "wordList" ? (
              <WordListView
                list={view.list}
                data={data}
                today={today}
                t={t}
                theme={theme}
                onThemeChange={setThemeOverride}
                onOpen={(v) => setView(v)}
              />
            ) : (
              <HomeView data={data} today={today} auth={auth} t={t} lang={lang} theme={theme} onOpen={(v) => setView(v)} onThemeChange={setThemeOverride} onLanguageChange={setLangOverride} />
            )}
          </div>
          <BottomNav view={view} t={t} showPinyin={bookDirection(data.settings.currentBook) === "zh"} onOpen={(v) => setView(v)} />
        </>
      )}
    </div>
  );
}


/* ------------------------- Figma design shell ------------------------- */

function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <span
        aria-hidden="true"
        className="jp-text flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#779be7] text-xl font-bold text-white shadow-[0_6px_16px_rgba(119,155,231,0.45)]"
        lang="ja"
      >
        単
      </span>
      {!compact && (
        <span className="text-xl font-bold tracking-[-0.04em] text-[var(--accent-deep)]">Tango</span>
      )}
    </span>
  );
}

/** 40px circular outline dark-mode toggle: the dedicated appearance
 * control (Settings no longer has one), persisted via updateSettings.
 * countdownSeconds is passed through unchanged (legacy stored field). */
function AppearanceToggle({
  data,
  today,
  t,
  theme,
  onThemeChange,
}: {
  data: Overview;
  today: string;
  t: Strings;
  theme: Appearance;
  onThemeChange: (t: Appearance | null) => void;
}) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: async (appearance: Appearance) =>
      api.updateSettings({
        today,
        dailyGoal: data.settings.dailyGoal,
        countdownSeconds: data.settings.countdownSeconds,
        appearance,
        language: data.settings.language,
        cardFront: normalizeCardFront(data.settings.cardFront),
        cardsGoal: data.settings.cardsGoal,
        sounds: data.settings.sounds,
        toneColours: data.settings.toneColours,
      }),
    onError: () => onThemeChange(null),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["overview", today] }),
  });
  const next: Appearance = theme === "dark" ? "light" : "dark";
  return (
    <button
      type="button"
      aria-label={next === "dark" ? t.toggleDarkAria : t.toggleLightAria}
      onClick={() => {
        onThemeChange(next);
        save.mutate(next);
      }}
      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)] transition-colors hover:text-[var(--text)]"
    >
      {theme === "dark" ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
    </button>
  );
}

function PageHeader({
  title,
  sub,
  data,
  today,
  t,
  theme,
  onThemeChange,
}: {
  title: string;
  sub?: string;
  data: Overview;
  today: string;
  t: Strings;
  theme: Appearance;
  onThemeChange: (t: Appearance | null) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-3xl font-bold tracking-tight text-[var(--text)] md:text-4xl">{title}</h1>
        {sub && <p className="mt-2 text-[15px] leading-relaxed text-[var(--ink-2)]">{sub}</p>}
      </div>
      <AppearanceToggle data={data} today={today} t={t} theme={theme} onThemeChange={onThemeChange} />
    </div>
  );
}

const pageMainClass =
  "mx-auto w-full max-w-[1180px] px-5 pb-32 pt-6 md:px-9 lg:px-12 lg:pb-14 lg:pt-10";

/* ---------------------------------- Home ---------------------------------- */

function HomeView({
  data,
  today,
  auth,
  t,
  lang,
  theme,
  onOpen,
  onThemeChange,
}: {
  data: Overview;
  today: string;
  auth: AuthState;
  t: Strings;
  lang: UiLanguage;
  theme: Appearance;
  onOpen: (v: View) => void;
  onThemeChange: (t: Appearance | null) => void;
  onLanguageChange: (l: UiLanguage | null) => void;
}) {
  const [bookPickerOpen, setBookPickerOpen] = useState(false);
  const newDeck = deckFor(data, "new");
  const troubleDeck = deckFor(data, "learning");
  const reviewDeck = deckFor(data, "review");
  const startPartition: PartitionKey | null =
    newDeck.length > 0 ? "new" : troubleDeck.length > 0 ? "learning" : reviewDeck.length > 0 ? "review" : null;
  const startSubtitle =
    startPartition === "new"
      ? t.newToday(newDeck.length, data.today.newLearned, data.today.goal)
      : startPartition === "learning"
        ? t.newDoneTrouble
        : startPartition === "review"
          ? t.newDoneReview
          : t.noWords;
  const mistakesCount = [
    ...data.partitions.new,
    ...data.partitions.learning,
    ...data.partitions.review,
    ...data.partitions.mastered,
  ].filter((w) => w.unknownCount + w.fuzzyCount > 0).length;
  const currentBook = data.settings.currentBook;
  const wentThrough = data.learnedCount;
  const nickname = auth.profile.nickname || auth.user?.name || "";
  // This week (Mon-Sun) from real studyDays activity.
  const week = useMemo(() => {
    const now = new Date(`${today}T00:00:00`);
    const mondayOffset = (now.getDay() + 6) % 7;
    const byDay = new Map(data.activity.map((d) => [d.day, d.reviews]));
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(now);
      d.setDate(now.getDate() - mondayOffset + i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      return { key, weekday: d.getDay(), reviews: byDay.get(key) ?? 0, isToday: key === today };
    });
  }, [data.activity, today]);
  const weekDone = week.reduce((sum, d) => sum + d.reviews, 0);
  const weekGoal = data.settings.cardsGoal * 7;
  const weekMax = Math.max(data.settings.cardsGoal, ...week.map((d) => d.reviews), 1);
  const statCards = [
    {
      icon: Target,
      tint: "var(--accent-tint)",
      color: "var(--accent-deep)",
      value: `${data.today.newLearned}/${data.today.goal}`,
      label: t.statTodayGoal,
    },
    {
      icon: Flame,
      tint: "var(--orange-badge-bg)",
      color: "var(--orange-deep)",
      value: t.daysUnit(data.stats.streak),
      label: t.statStreak,
    },
    {
      icon: BookOpen,
      tint: "var(--accent-tint)",
      color: "var(--accent-deep)",
      value: String(data.stats.totalLearned),
      label: t.statLearnedWords,
    },
    {
      icon: Clock,
      tint: "var(--orange-badge-bg)",
      color: "var(--orange-deep)",
      value: formatDuration(data.today.seconds),
      label: t.statStudyTime,
    },
  ];

  return (
    <main className={`${pageMainClass} max-lg:pb-52`}>
      <div className="mb-6 flex items-center justify-between lg:hidden">
        <Logo />
        <AccountButton auth={auth} t={t} onClick={() => onOpen({ kind: "me" })} />
      </div>
      <PageHeader
        title={nickname ? `${greeting(t)}，${nickname}` : greeting(t)}
        sub={dateLine(lang)}
        data={data}
        today={today}
        t={t}
        theme={theme}
        onThemeChange={onThemeChange}
      />

      {/* Hero: current book */}
      <section
        aria-label={t.bookStatsAria}
        className="hero-card spring-in relative mt-8 overflow-hidden rounded-[28px] p-8 text-white shadow-[0_20px_44px_rgba(119,155,231,0.35)] md:p-10"
      >
        <span aria-hidden="true" className="absolute -right-16 -top-24 h-72 w-72 rounded-full bg-white/10" />
        <span aria-hidden="true" className="absolute -bottom-32 right-40 h-56 w-56 rounded-full bg-white/10" />
        <div className="relative flex items-center gap-6 md:gap-10">
          <div className="min-w-0 flex-1">
            <span className="inline-flex items-center rounded-full bg-white/20 px-3 py-1 text-xs font-semibold tracking-wide">
              {t.nowLearning}
            </span>
            <h2 className="mt-4 text-3xl font-bold tracking-tight md:text-4xl">{bookTitle(t, currentBook)}</h2>
            <p className="mt-2 text-[15px] text-white/85 tabular-nums">
              {t.bookProgressLine(wentThrough, data.total)}
              {data.total > 0 && ` · ${Math.round((wentThrough / data.total) * 1000) / 10}%`}
            </p>
            <p className="mt-1 text-sm text-white/75">{startSubtitle}</p>
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={startPartition == null && data.queuedCount === 0}
                aria-label={startPartition == null && data.queuedCount === 0 ? t.startNoneAria : t.startAria(startSubtitle)}
                onClick={() => {
                  // Start sheet first: 今日学习计划 (mixed reviews +
                  // new) or 无限模式 (whole book).
                  onOpen({ kind: "deck", partition: "mixed" });
                }}
                className="start-btn flex items-center gap-2 rounded-full bg-white px-6 py-3 font-bold text-[#4e6fae] shadow-sm disabled:opacity-50"
              >
                {t.startLearning}
                <ArrowRight size={18} aria-hidden="true" className="start-arrow" />
              </button>
              <button
                type="button"
                onClick={() => setBookPickerOpen(true)}
                aria-label={t.changeBookAria}
                className="hero-secondary-btn flex items-center gap-2 rounded-full border border-white/60 px-5 py-3 font-semibold text-white hover:bg-white/10"
              >
                <ArrowLeftRight size={16} aria-hidden="true" />
                {t.changeBookBtn}
              </button>
            </div>
          </div>
          {/* Rotated orange book cover for the current book */}
          <div aria-hidden="true" className="book-cover relative hidden shrink-0 rotate-[6deg] sm:block">
            <div className="flex h-44 w-32 flex-col items-center justify-center rounded-l-md rounded-r-2xl bg-[#e8945a] px-3 text-center shadow-[0_18px_36px_rgba(0,0,0,0.22)] md:h-52 md:w-36">
              <span className="absolute inset-y-0 left-2 w-px bg-white/50" />
              <span className="text-xs font-bold tracking-[0.35em]">{bookExam(currentBook)}</span>
              <span className="mt-2 text-5xl font-bold leading-none">{bookLevel(currentBook)}</span>
              <span className="mt-3 text-xs font-semibold tracking-[0.3em]">{t.wordBook}</span>
            </div>
          </div>
        </div>
      </section>

      {/* Pinyin entry (Chinese direction): tone/initial/final chart */}
      {bookDirection(currentBook) === "zh" && (
        <button
          type="button"
          onClick={() => onOpen({ kind: "pinyin" })}
          aria-label={`${t.navPinyin}，${t.pinyinHomeSub}`}
          className="home-entry mt-4 flex w-full items-center gap-4 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 text-left shadow-[var(--panel-shadow)]"
        >
          <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#e1f3fb] text-[#1d8fc1]">
            <Languages size={21} aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-semibold">{t.pinyinTitle}</span>
            <span className="mt-0.5 block text-sm text-[var(--dim)]">
              {t.pinyinHomeSub} · {t.pinyinOverall(pinyinMasteredCount(data.pinyin), PINYIN_ITEMS.length)}
            </span>
          </span>
          <span aria-hidden="true" className="hidden shrink-0 gap-1.5 sm:flex">
            {PINYIN_TONES.map((item) => (
              <span key={item.id} className="rounded-lg bg-[var(--accent-tint)] px-2 py-1 text-sm font-semibold text-[var(--accent-deep)]">
                {item.label}
              </span>
            ))}
          </span>
          <ChevronRight size={20} aria-hidden="true" className="home-entry-chevron shrink-0 text-[var(--faint)]" />
        </button>
      )}

      {/* Stat cards */}
      <section aria-label={t.bookStatsAria} className="mt-6 grid grid-cols-2 gap-4 xl:grid-cols-4">
        {statCards.map((card, cardIndex) => {
          const Icon = card.icon;
          return (
            <div
              key={card.label}
              className="spring-in rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--panel-shadow)]"
              style={{ animationDelay: `${cardIndex * 70}ms` }}
            >
              <span
                aria-hidden="true"
                className={`flex h-10 w-10 items-center justify-center rounded-2xl ${card.icon === Flame ? "flame-pulse" : ""}`}
                style={{ backgroundColor: card.tint, color: card.color }}
              >
                <Icon size={20} aria-hidden="true" />
              </span>
              <p className="mt-4 text-[28px] font-bold leading-none tabular-nums text-[var(--text)]">{card.value}</p>
              <p className="mt-2 text-sm font-medium text-[var(--dim)]">{card.label}</p>
            </div>
          );
        })}
      </section>

      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        {/* Weekly progress */}
        <section
          aria-label={t.weeklyProgress}
          className="flex h-full flex-col rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--panel-shadow)]"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-lg font-semibold tracking-tight">{t.weeklyProgress}</h2>
            <p className="text-sm tabular-nums text-[var(--dim)]">
              {t.weeklySub(weekDone, weekGoal)}
              {weekGoal > 0 && ` · ${Math.min(100, Math.round((weekDone / weekGoal) * 100))}%`}
            </p>
          </div>
          <div className="mt-6 flex min-h-36 flex-1 items-end gap-3 md:gap-5" role="img" aria-label={t.weeklySub(weekDone, weekGoal)}>
            {week.map((day) => (
              <div key={day.key} className="flex flex-1 flex-col items-center gap-2">
                <span className="text-xs font-semibold tabular-nums text-[var(--dim)]">{day.reviews}</span>
                <div className="flex h-24 w-full max-w-12 items-end overflow-hidden rounded-t-xl bg-[var(--accent-tint)]">
                  <div
                    className="week-bar w-full rounded-t-xl"
                    style={{
                      height: `${Math.max(day.reviews > 0 ? 8 : 0, (day.reviews / weekMax) * 100)}%`,
                      backgroundColor: day.isToday ? "#779be7" : "#dbe7ff",
                    }}
                  />
                </div>
                <span className={`text-xs font-semibold ${day.isToday ? "text-[var(--accent-deep)]" : "text-[var(--faint)]"}`}>
                  {t.weekdayShort[day.weekday]}
                </span>
              </div>
            ))}
          </div>
          <dl className="mt-5 flex items-start justify-between gap-2 border-t border-[var(--border)] px-2 pt-4 text-center">
            <div>
              <dd className="text-[15px] font-semibold tabular-nums">{data.today.newLearned}/{data.today.goal}</dd>
              <dt className="mt-0.5 text-xs text-[var(--dim)]">{t.todayNew}</dt>
            </div>
            <div>
              <dd className="text-[15px] font-semibold tabular-nums">{data.today.reviews}</dd>
              <dt className="mt-0.5 text-xs text-[var(--dim)]">{t.todayMemory}</dt>
            </div>
            <div>
              <dd className="text-[15px] font-semibold tabular-nums">{formatDuration(data.today.seconds)}</dd>
              <dt className="mt-0.5 text-xs text-[var(--dim)]">{t.todayTime}</dt>
            </div>
          </dl>
        </section>

        {/* Quick entries: review / learned words / mistakes */}
        <section aria-label={t.startSectionAria} className="flex h-full flex-col gap-4">
          <button
            type="button"
            onClick={() => onOpen({ kind: "review" })}
            aria-label={troubleDeck.length === 0 ? t.reviewNoneAria : t.reviewAria(troubleDeck.length)}
            className="home-entry flex flex-1 items-center gap-4 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6 text-left shadow-[var(--panel-shadow)]"
          >
            <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[var(--orange-badge-bg)] text-[var(--orange-deep)]">
              <RotateCcw size={21} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-base font-semibold">{t.review}</span>
              <span className="mt-0.5 block text-sm tabular-nums text-[var(--dim)]">
                {troubleDeck.length === 0 ? t.reviewNone : t.reviewDueCount(troubleDeck.length)}
              </span>
            </span>
            <ChevronRight size={20} aria-hidden="true" className="home-entry-chevron shrink-0 text-[var(--faint)]" />
          </button>
          <button
            type="button"
            aria-label={t.studiedAria(data.learnedCount)}
            onClick={() => onOpen({ kind: "wordList", list: "studied" })}
            className="home-entry flex flex-1 items-center gap-4 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6 text-left shadow-[var(--panel-shadow)]"
          >
            <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[var(--accent-tint)] text-[var(--accent-deep)]">
              <BookOpen size={21} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-base font-semibold">{t.learnedTitle}</span>
              <span className="mt-0.5 block text-sm tabular-nums text-[var(--dim)]">{t.wordsUnit(data.learnedCount)}</span>
            </span>
            <ChevronRight size={20} aria-hidden="true" className="home-entry-chevron shrink-0 text-[var(--faint)]" />
          </button>
          <button
            type="button"
            aria-label={t.mistakesAria(mistakesCount)}
            onClick={() => onOpen({ kind: "wordList", list: "mistakes" })}
            className="home-entry flex flex-1 items-center gap-4 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6 text-left shadow-[var(--panel-shadow)]"
          >
            <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[var(--orange-badge-bg)] text-[var(--orange-badge-text)]">
              <NotebookPen size={21} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-base font-semibold">{t.mistakes}</span>
              <span className="mt-0.5 block text-sm tabular-nums text-[var(--dim)]">{t.wordsUnit(mistakesCount)}</span>
            </span>
            <ChevronRight size={20} aria-hidden="true" className="home-entry-chevron shrink-0 text-[var(--faint)]" />
          </button>
        </section>
      </div>

      {bookPickerOpen && (
        <BookPicker data={data} today={today} t={t} onClose={() => setBookPickerOpen(false)} />
      )}

      {/* Mobile primary action in the thumb zone: a sticky bar above
          the bottom nav, so 开始学习 is always one thumb tap away
          however far the home screen is scrolled. Desktop keeps the
          hero button only. */}
      <div
        className="fixed inset-x-3 z-10 lg:hidden"
        style={{ bottom: "calc(5.75rem + env(safe-area-inset-bottom))" }}
      >
        <div className="flex items-center gap-3 rounded-full border border-[var(--border)] bg-[var(--surface)] py-2 pl-5 pr-2 shadow-[0_14px_36px_rgba(78,111,174,0.22)]">
          <span className="min-w-0 flex-1 truncate text-sm tabular-nums text-[var(--ink-2)]">
            {startSubtitle}
          </span>
          <button
            type="button"
            disabled={startPartition == null && data.queuedCount === 0}
            aria-label={startPartition == null && data.queuedCount === 0 ? t.startNoneAria : t.startAria(startSubtitle)}
            onClick={() => onOpen({ kind: "deck", partition: "mixed" })}
            className="btn-3d flex h-12 shrink-0 items-center gap-2 rounded-full bg-[#779be7] px-6 font-bold text-white disabled:opacity-50"
          >
            {t.startLearning}
            <ArrowRight size={17} aria-hidden="true" className="start-arrow" />
          </button>
        </div>
      </div>
    </main>
  );
}

/* -------------------------------- Account --------------------------------- */
/* Preset avatars: simple white motifs on soft colours, no emoji. */
const AVATAR_PRESETS: { id: string; bg: string; path: string }[] = [
  { id: "sakura", bg: "#f2a7bb", path: "M24 8c2.6 3.4 2.6 7.6 0 11-2.6-3.4-2.6-7.6 0-11Zm11.3 5.7c-.5 4.3-3 7.5-7.1 8.7.5-4.3 3-7.5 7.1-8.7ZM12.7 13.7c4.1 1.2 6.6 4.4 7.1 8.7-4.1-1.2-6.6-4.4-7.1-8.7ZM17 34.5c1.8-3.9 5.2-6 9.4-5.9-1.8 3.9-5.2 6-9.4 5.9Zm14 0c-4.2.1-7.6-2-9.4-5.9 4.2-.1 7.6 2 9.4 5.9Z" },
  { id: "wave", bg: "#5b8def", path: "M6 30c5-6 10-6 15 0s10 6 15 0v6c-5 6-10 6-15 0s-10-6-15 0v-6Zm0-12c5-6 10-6 15 0s10 6 15 0v6c-5 6-10 6-15 0s-10-6-15 0v-6Z" },
  { id: "mountain", bg: "#3aa79b", path: "M4 38 19 14l7 10 5-6 13 20H4Zm24.5-16.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z" },
  { id: "sun", bg: "#f0a13c", path: "M24 14a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0-10 2.5 6h-5L24 4Zm0 40-2.5-6h5L24 44ZM4 24l6-2.5v5L4 24Zm40 0-6 2.5v-5l6 2.5ZM9.9 9.9l5.6 2.8-3.5 3.5L9.9 9.9Zm28.2 28.2-5.6-2.8 3.5-3.5 2.1 6.3Zm0-28.2-2.1 6.3-3.5-3.5 5.6-2.8ZM9.9 38.1l2.1-6.3 3.5 3.5-5.6 2.8Z" },
  { id: "leaf", bg: "#62b26a", path: "M38 10C24 10 12 20 11 34c-.1 2 1 3 3 3 14-1 24-13 24-27Zm-4.5 4.5C28 24 21 31 14.5 35.5 19 28 26 21 33.5 14.5Z" },
  { id: "moon", bg: "#5a5fb8", path: "M33 6a18 18 0 1 0 9 27A20 20 0 0 1 33 6Zm7.5 2 1.3 3.2L45 12.5l-3.2 1.3L40.5 17l-1.3-3.2L36 12.5l3.2-1.3L40.5 8Z" },
  { id: "star", bg: "#9a6bd8", path: "m24 5 5.6 12.4L43 19l-10 9 2.8 13.2L24 34.4l-11.8 6.8L15 28 5 19l13.4-1.6L24 5Z" },
  { id: "book", bg: "#d8735f", path: "M24 13c-3-2.7-7.5-3.8-14-3.8v27c6.5 0 11 1.1 14 3.8 3-2.7 7.5-3.8 14-3.8v-27c-6.5 0-11 1.1-14 3.8Zm0 4.2v18.4c-2.8-2-6.4-3-10.5-3.2V15.2c4.1.2 7.7 1.2 10.5 3Zm3.5 15.2V17.2c2.8-1.8 6.4-2.8 10.5-3v18.2c-4.1.2-7.7 1.2-10.5 3Z" },
];

function PresetAvatar({ id, size }: { id: string; size: number }) {
  const preset = AVATAR_PRESETS.find((a) => a.id === id) ?? AVATAR_PRESETS[0];
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className="shrink-0 rounded-full">
      <circle cx="24" cy="24" r="24" fill={preset.bg} />
      <path d={preset.path} fill="#fff" opacity="0.95" />
    </svg>
  );
}

function UserAvatar({ auth, size }: { auth: AuthState; size: number }) {
  const user = auth.user!;
  if (auth.profile.avatar) return <PresetAvatar id={auth.profile.avatar} size={size} />;
  if (user.avatarUrl)
    return (
      <img src={user.avatarUrl} alt="" width={size} height={size}
        className="shrink-0 rounded-full object-cover" referrerPolicy="no-referrer" />
    );
  const name = auth.profile.nickname || user.name;
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const initials =
    parts.length >= 2
      ? `${parts[0].slice(0, 1)}${parts[1].slice(0, 1)}`.toUpperCase()
      : /^[A-Za-z]/.test(name.trim())
        ? name.trim().slice(0, 2).toUpperCase()
        : name.slice(0, 1);
  return (
    <span aria-hidden="true" style={{ width: size, height: size, fontSize: size * (initials.length > 1 ? 0.36 : 0.45) }}
      className="flex shrink-0 items-center justify-center rounded-full bg-[#d8b285] font-bold text-[#5b4632]">
      {initials}
    </span>
  );
}


// Header account entry: 登录 when signed out, avatar + name when in.
function AccountButton({ auth, t, onClick }: { auth: AuthState; t: Strings; onClick: () => void }) {
  const user = auth.user;
  if (!user) {
    if (auth.status === "checking") {
      // Session lookup / OAuth return still settling: neutral
      // placeholder instead of flashing 登录 at a signed-in user.
      return (
        <span aria-label={t.checkingLogin}
          className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--surface)]">
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-[var(--dim)] border-t-transparent" />
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={t.loginAria}
        className="flex h-11 items-center gap-1.5 rounded-full bg-[var(--surface)] px-4 text-sm font-medium text-[var(--text-2)]"
      >
        <User size={16} aria-hidden="true" />
        {t.login}
      </button>
    );
  }
  const displayName = auth.profile.nickname || user.name;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t.accountAria(displayName)}
      className="flex h-11 max-w-[160px] items-center gap-2 rounded-full bg-[var(--surface)] py-1 pl-1 pr-4 text-sm font-medium text-[var(--text-2)]"
    >
      <UserAvatar auth={auth} size={28} />
      <span className="truncate">{displayName}</span>
    </button>
  );
}

function DiscordLogo() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0" fill="currentColor">
      <path d="M20.32 4.37a19.8 19.8 0 0 0-4.93-1.51 13.78 13.78 0 0 0-.64 1.28 18.27 18.27 0 0 0-5.5 0 13.78 13.78 0 0 0-.64-1.28h-.05A19.74 19.74 0 0 0 3.64 4.37C.53 9.05-.32 13.58.1 18.06a19.9 19.9 0 0 0 6.04 3.03c.49-.66.93-1.37 1.3-2.1a12.9 12.9 0 0 1-2.05-.98c.17-.12.34-.25.5-.38a14.2 14.2 0 0 0 12.22 0c.16.13.33.26.5.38-.65.39-1.34.72-2.05.98.37.73.81 1.44 1.3 2.1a19.84 19.84 0 0 0 6.04-3.03c.5-5.18-.84-9.68-3.58-13.69ZM8.02 15.33c-1.18 0-2.16-1.08-2.16-2.42s.95-2.42 2.16-2.42c1.21 0 2.18 1.1 2.16 2.42 0 1.34-.95 2.42-2.16 2.42Zm7.97 0c-1.18 0-2.15-1.08-2.15-2.42s.95-2.42 2.15-2.42c1.22 0 2.18 1.1 2.16 2.42 0 1.34-.94 2.42-2.16 2.42Z" />
    </svg>
  );
}

function GitHubLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" className="shrink-0" fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function AccountSheet({ auth, t, onClose }: { auth: AuthState; t: Strings; onClose: () => void }) {
  const [busy, setBusy] = useState<OAuthProvider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nickname, setNickname] = useState(auth.profile.nickname ?? "");
  const [savedNote, setSavedNote] = useState(false);
  const user = auth.user;
  const displayName = auth.profile.nickname || user?.name || "";

  const signIn = async (provider: OAuthProvider) => {
    if (busy) return;
    setBusy(provider);
    setError(null);
    const message = await signInWithProvider(provider);
    if (message) {
      // On success the browser redirects to the provider, so only an
      // error ever returns here.
      setBusy(null);
      setError(t.loginFail);
    }
  };

  const syncText =
    auth.status === "syncing"
      ? t.syncing
      : auth.status === "synced"
        ? t.synced
        : auth.status === "error"
          ? t.syncFail
          : "";

  return (
    <div
      className="fixed inset-0 z-20 flex items-end justify-center bg-black/60 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={t.account}
      onClick={onClose}
    >
      <div
        className="sheet-up w-full max-w-xl rounded-t-3xl bg-[var(--surface)] px-5 pb-safe pt-4 text-[var(--text)] sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">{user ? t.account : t.loginSync}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t.closeAccount}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--dim)]"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {user ? (
          <div className="pb-4 pt-4">
            <div className="flex items-center gap-3.5">
              <UserAvatar auth={auth} size={48} />
              <div className="min-w-0">
                <p className="truncate font-semibold">{displayName}</p>
                {user.email && <p className="truncate text-sm text-[var(--dim)]">{user.email}</p>}
              </div>
            </div>

            <div className="mt-5">
              <label htmlFor="tango-nickname" className="text-sm font-medium text-[var(--text-2)]">
                {t.nickname}
              </label>
              <div className="mt-2 flex gap-2">
                <input
                  id="tango-nickname"
                  value={nickname}
                  onChange={(e) => { setNickname(e.target.value); setSavedNote(false); }}
                  placeholder={user.name}
                  maxLength={24}
                  className="min-w-0 flex-1 rounded-2xl bg-[var(--surface-2)] px-4 py-3 text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
                />
                <button
                  type="button"
                  onClick={() => { updateProfile({ nickname }); setSavedNote(true); }}
                  className="shrink-0 rounded-2xl bg-[var(--accent)] px-4 py-3 font-medium text-[var(--on-accent)]"
                >
                  {t.save}
                </button>
              </div>
              {savedNote && <p className="mt-2 text-xs text-[var(--dim)]" role="status">{t.savedNote}</p>}
            </div>

            <div className="mt-5">
              <p className="text-sm font-medium text-[var(--text-2)]">{t.avatar}</p>
              <div className="mt-2.5 flex flex-wrap gap-2.5">
                {AVATAR_PRESETS.map((preset) => {
                  const selected = auth.profile.avatar === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-label={t.chooseAvatar(t.avatarLabels[preset.id] ?? preset.id)}
                      aria-pressed={selected}
                      onClick={() => updateProfile({ avatar: preset.id })}
                      className={`rounded-full p-0.5 ${selected ? "ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--surface)]" : ""}`}
                    >
                      <PresetAvatar id={preset.id} size={44} />
                    </button>
                  );
                })}
                {user.avatarUrl && (
                  <button
                    type="button"
                    aria-label={t.useAccountAvatar}
                    aria-pressed={!auth.profile.avatar}
                    onClick={() => updateProfile({ avatar: "" })}
                    className={`rounded-full p-0.5 ${!auth.profile.avatar ? "ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--surface)]" : ""}`}
                  >
                    <img src={user.avatarUrl} alt="" width={44} height={44}
                      className="rounded-full object-cover" referrerPolicy="no-referrer" />
                  </button>
                )}
              </div>
            </div>
            <p className="mt-4 text-sm leading-relaxed text-[var(--dim)]" role="status">
              {syncText}
              {user.provider === "github"
                ? t.providerAccount("GitHub")
                : user.provider === "discord"
                  ? t.providerAccount("Discord")
                  : ""}
            </p>
            <button
              type="button"
              onClick={() => {
                void signOut();
                onClose();
              }}
              className="mt-5 flex w-full items-center justify-center gap-2 rounded-2xl bg-[var(--surface-2)] px-4 py-3 font-medium text-[var(--text)]"
            >
              <LogOut size={17} aria-hidden="true" />
              {t.signOut}
            </button>
            <p className="mt-3 text-center text-xs leading-relaxed text-[var(--dim)]">
              {t.signOutNote}
            </p>
          </div>
        ) : (
          <div className="pb-4 pt-3">
            <p className="text-sm leading-relaxed text-[var(--dim)]">
              {t.loginDesc}
            </p>
            <div className="mt-4 space-y-2.5">
              <button
                type="button"
                disabled={!auth.configured || busy !== null}
                onClick={() => void signIn("github")}
                className="flex w-full items-center justify-center gap-2.5 rounded-2xl bg-[var(--surface-2)] px-4 py-3 font-medium text-[var(--text)] transition-opacity disabled:opacity-45"
              >
                <GitHubLogo />
                {busy === "github" ? t.redirecting : t.providerLogin("GitHub")}
              </button>
              <button
                type="button"
                disabled={!auth.configured || busy !== null}
                onClick={() => void signIn("discord")}
                className="flex w-full items-center justify-center gap-2.5 rounded-2xl bg-[#5865F2] px-4 py-3 font-medium text-white transition-opacity disabled:opacity-45"
              >
                <DiscordLogo />
                {busy === "discord" ? t.redirecting : t.providerLogin("Discord")}
              </button>
            </div>
            {!auth.configured && (
              <p className="mt-3 text-center text-xs leading-relaxed text-[var(--dim)]">
                {t.syncNotConfigured}
              </p>
            )}
            {(error || auth.authError) && (
              <p role="alert" className="mt-3 text-center text-sm font-medium text-[#e5484d]">
                {error ?? t.loginIncomplete(auth.authError ?? "")}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/*
 * Book picker: JLPT books (learn Japanese) and HSK books (learn
 * Chinese, reverse direction), each with size and progress. Tapping
 * another book switches to it and unlocks today's new words there;
 * each book keeps its own progress. Data attributions live here
 * instead of on the dashboard.
 */
function BookPicker({
  data,
  today,
  t,
  onClose,
}: {
  data: Overview;
  today: string;
  t: Strings;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [selecting, setSelecting] = useState<Book | null>(null);
  const [selectError, setSelectError] = useState<string | null>(null);
  const currentBook = data.settings.currentBook;

  const select = useMutation({
    mutationFn: async (book: Book) => api.selectBook({ today, book }),
    onSuccess: () => {
      setSelectError(null);
      onClose();
    },
    onError: () => setSelectError(t.selectBookFail),
    onSettled: () => {
      setSelecting(null);
      queryClient.invalidateQueries({ queryKey: ["overview", today] });
    },
  });

  const choose = (book: Book) => {
    if (select.isPending) return;
    if (book === currentBook) {
      onClose();
      return;
    }
    setSelecting(book);
    select.mutate(book);
  };

  const sections: { direction: Direction; title: string }[] = [
    { direction: "ja", title: t.jlptSection },
    { direction: "zh", title: t.hskSection },
  ];

  return (
    <div
      className="fixed inset-0 z-20 flex items-end justify-center bg-black/60 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={t.selectBook}
      onClick={onClose}
    >
      <div
        className="sheet-up max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-t-3xl bg-[var(--surface)] px-5 pb-safe pt-4 text-[var(--text)] sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">{t.selectBook}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t.closeSelectBook}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--dim)]"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {sections.map((section) => (
          <div key={section.direction}>
            <h3 className="mt-5 text-sm font-semibold text-[var(--dim)]">{section.title}</h3>
            <ul className="mt-2.5 space-y-2">
              {data.books
                .filter((entry) => entry.direction === section.direction)
                .map((entry) => {
                  const isCurrent = entry.book === currentBook;
                  const pct = entry.total
                    ? Math.min(100, (entry.learned / entry.total) * 100)
                    : 0;
                  const title = bookTitle(t, entry.book);
                  return (
                    <li key={entry.book}>
                      <button
                        type="button"
                        disabled={select.isPending}
                        aria-pressed={isCurrent}
                        aria-label={
                          isCurrent
                            ? t.currentBookAria(title, entry.learned, entry.total)
                            : t.switchBookAria(title, entry.learned, entry.total)
                        }
                        onClick={() => choose(entry.book)}
                        className={`flex w-full items-center gap-3.5 rounded-2xl px-3.5 py-3 text-left transition-colors disabled:opacity-60 ${
                          isCurrent ? "bg-[var(--chip)]" : "bg-[var(--surface-2)]"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`relative flex h-14 w-11 shrink-0 flex-col items-center justify-center overflow-hidden rounded-l-sm rounded-r-lg ${
                            isCurrent
                              ? "bg-[var(--accent)] text-[var(--on-accent)]"
                              : "bg-[var(--surface)] text-[var(--dim)]"
                          }`}
                        >
                          <span className="absolute inset-y-0 left-1 w-px bg-current opacity-30" />
                          <span className="text-[8px] font-semibold tracking-[0.25em]">
                            {bookExam(entry.book)}
                          </span>
                          <span className="text-lg font-bold leading-tight">
                            {bookLevel(entry.book)}
                          </span>
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline justify-between gap-2">
                            <span className="font-semibold">{title}</span>
                            <span className="shrink-0 text-sm tabular-nums text-[var(--dim)]">
                              {selecting === entry.book
                                ? t.opening
                                : `${entry.learned} / ${t.wordsUnit(entry.total)}`}
                            </span>
                          </span>
                          <span className="mt-2 block h-1.5 overflow-hidden rounded-full bg-[var(--surface)]">
                            <span
                              className="block h-full rounded-full bg-[var(--accent)]"
                              style={{ width: `${pct}%` }}
                            />
                          </span>
                        </span>
                        {isCurrent && (
                          <Check size={20} strokeWidth={3} aria-hidden="true" className="shrink-0 text-[var(--accent)]" />
                        )}
                      </button>
                    </li>
                  );
                })}
            </ul>
          </div>
        ))}

        {selectError && (
          <p role="alert" className="mt-3 text-sm font-medium text-[#e5484d]">
            {selectError}
          </p>
        )}
        <p className="pb-4 pt-4 text-center text-xs leading-relaxed text-[var(--dim)]">
          {t.sourcePrefix}{" "}
          <a
            href="https://github.com/5mdld/anki-jlpt-decks"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            egg rolls JLPT
          </a>{" "}
          (CC BY-NC 4.0) · HSK:{" "}
          <a
            href="https://github.com/krmanik/HSK-3.0-words-list"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            HSK-3.0-words-list
          </a>{" "}
          (CC BY-SA 4.0) /{" "}
          <a
            href="https://hanbi.apps.air.build/data/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            Hanbi
          </a>{" "}
          (CC BY-SA 4.0) ·{" "}
          <a
            href="https://github.com/hugolpz/audio-cmn"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            audio-cmn
          </a>{" "}
          (CC BY-SA 4.0)
          {t.sourceAdapted}
        </p>
      </div>
    </div>
  );
}

function SettingsPanel({
  data,
  today,
  t,
  lang,
  onClose,
  onLanguageChange,
  embedded = false,
}: {
  data: Overview;
  today: string;
  t: Strings;
  lang: UiLanguage;
  onClose: () => void;
  embedded?: boolean;
  onLanguageChange: (l: UiLanguage | null) => void;
}) {
  const queryClient = useQueryClient();
  const [dailyGoal, setDailyGoal] = useState<DailyGoal>(
    (DAILY_GOAL_OPTIONS as readonly number[]).includes(data.settings.dailyGoal)
      ? (data.settings.dailyGoal as DailyGoal)
      : 20,
  );
  const [language, setLanguage] = useState<UiLanguage>(lang);
  const [cardFront, setCardFront] = useState<CardFrontDisplay>(() =>
    normalizeCardFront(data.settings.cardFront),
  );
  // Only the card-front section for the current book's direction is
  // shown (JLPT → Japanese, HSK → Chinese); both stay persisted.
  const direction = bookDirection(data.settings.currentBook);
  const [cardsGoal, setCardsGoal] = useState(data.settings.cardsGoal);
  const [sounds, setSounds] = useState(data.settings.sounds);
  const [toneColours, setToneColours] = useState(data.settings.toneColours);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Accordion: only one settings row expanded at a time.
  const [openRow, setOpenRow] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async (next: {
      dailyGoal: DailyGoal;
      language: UiLanguage;
      cardFront: CardFrontDisplay;
      cardsGoal: number;
      sounds: boolean;
      toneColours: boolean;
    }) =>
      // countdownSeconds is a legacy stored field (timer feature
      // removed; kept in the synced store for compatibility) and
      // appearance is owned by the header toggle — pass both through
      // unchanged so saving other settings never resets them.
      api.updateSettings({
        today,
        countdownSeconds: data.settings.countdownSeconds,
        appearance: data.settings.appearance,
        ...next,
      }),
    onSuccess: () => setSaveError(null),
    onError: () => {
      setSaveError(t.settingsSaveFail);
      setDailyGoal(data.settings.dailyGoal as DailyGoal);
      setLanguage(data.settings.language);
      setCardFront(normalizeCardFront(data.settings.cardFront));
      setCardsGoal(data.settings.cardsGoal);
      setSounds(data.settings.sounds);
      setToneColours(data.settings.toneColours);
      onLanguageChange(null);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["overview", today] }),
  });

  const current = () => ({ dailyGoal, language, cardFront, cardsGoal, sounds, toneColours });
  const chooseGoal = (goal: DailyGoal) => {
    if (goal === dailyGoal || save.isPending) return;
    setDailyGoal(goal);
    save.mutate({ ...current(), dailyGoal: goal });
  };
  const chooseLanguage = (next: UiLanguage) => {
    if (next === language || save.isPending) return;
    setLanguage(next);
    onLanguageChange(next);
    save.mutate({ ...current(), language: next });
  };
  // Card-front checkboxes. The last remaining text element in a
  // direction cannot be unchecked (its checkbox is disabled), so the
  // front always shows something to recall from.
  const toggleCardFront = (
    dir: keyof CardFrontDisplay,
    key: "kana" | "romaji" | "hanzi" | "pinyin" | "pronunciation",
  ) => {
    if (save.isPending) return;
    const next = normalizeCardFront({
      ...cardFront,
      [dir]: { ...cardFront[dir], [key]: !cardFront[dir][key as keyof (typeof cardFront)[typeof dir]] },
    });
    setCardFront(next);
    save.mutate({ ...current(), cardFront: next });
  };

  const chooseCardsGoal = (goal: number) => {
    if (goal === cardsGoal || save.isPending) return;
    setCardsGoal(goal);
    save.mutate({ ...current(), cardsGoal: goal });
  };
  const toggleSounds = () => {
    if (save.isPending) return;
    setSounds(!sounds);
    save.mutate({ ...current(), sounds: !sounds });
  };
  const toggleToneColours = () => {
    if (save.isPending) return;
    setToneColours(!toneColours);
    save.mutate({ ...current(), toneColours: !toneColours });
  };

  const checkboxRow = (
    label: string,
    checked: boolean,
    disabled: boolean,
    onToggle: () => void,
  ) => (
    <label
      className={`chip-btn flex cursor-pointer items-center gap-2 rounded-full px-4 py-3 text-sm font-semibold ${
        checked ? "bg-[var(--surface-2)] text-[var(--text)]" : "bg-[var(--surface-2)] text-[var(--dim)]"
      } ${disabled ? "cursor-not-allowed opacity-50" : ""}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled || save.isPending}
        onChange={onToggle}
        className="h-4 w-4 shrink-0 accent-[var(--accent)]"
      />
      {label}
    </label>
  );

  const optionClass = (selected: boolean) =>
    `chip-btn rounded-full px-4 py-3 text-sm font-semibold tabular-nums disabled:opacity-50 ${
      selected ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface-2)] text-[var(--dim)]"
    }`;

  // Figma settings rows (screenshot): label left, current value +
  // chevron right; clicking slides the options open underneath
  // (accordion, one row at a time), value updates in the row.
  const switchControl = (
    label: string,
    checked: boolean,
    disabled: boolean,
    onToggle: () => void,
  ) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={`switch-track tap-44 relative h-8 w-[52px] shrink-0 rounded-full transition-colors disabled:opacity-50 ${
        checked ? "bg-[var(--green)]" : "bg-[var(--surface-2)]"
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute top-1 h-6 w-6 rounded-full bg-white shadow transition-all ${
          checked ? "left-[24px]" : "left-1"
        }`}
      />
    </button>
  );

  const settingRow = (
    id: string,
    label: string,
    value: string,
    desc: string,
    control: React.ReactNode,
  ) => {
    const open = openRow === id;
    return (
      <section key={id} aria-label={label}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`setting-options-${id}`}
          onClick={() => setOpenRow(open ? null : id)}
          className="settings-row flex w-full items-center gap-3 px-2 py-[18px] text-left"
        >
          <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-[var(--text)]">
            {label}
          </span>
          <span className="shrink-0 text-sm tabular-nums text-[var(--dim)]">{value}</span>
          <ChevronRight
            size={18}
            aria-hidden="true"
            className={`settings-chevron shrink-0 text-[var(--faint)] ${open ? "rotate-90" : ""}`}
          />
        </button>
        <div
          id={`setting-options-${id}`}
          inert={!open}
          className="grid transition-[grid-template-rows,opacity] duration-300 ease-out"
          style={{ gridTemplateRows: open ? "1fr" : "0fr", opacity: open ? 1 : 0 }}
        >
          <div className="min-h-0 overflow-hidden">
            <div className="pb-5">
              <p className="text-sm leading-relaxed text-[var(--dim)]">{desc}</p>
              <div className="mt-3 flex flex-wrap items-center gap-2">{control}</div>
            </div>
          </div>
        </div>
      </section>
    );
  };

  const cardFrontValue =
    direction === "ja"
      ? [
          cardFront.ja.kana && t.showKana,
          cardFront.ja.pronunciation && t.showPronunciation,
          cardFront.ja.romaji && t.showRomaji,
        ]
          .filter(Boolean)
          .join(" · ")
      : [
          cardFront.zh.pronunciation && t.showPronunciation,
          cardFront.zh.hanzi && t.showHanzi,
          cardFront.zh.pinyin && t.showPinyin,
        ]
          .filter(Boolean)
          .join(" · ");

  const body = (
    <>
      {!embedded && (
        <div className="flex items-center justify-between pb-2 pt-1">
          <h2 className="text-lg font-semibold tracking-tight">{t.settings}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t.closeSettings}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--dim)]"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="divide-y divide-[var(--border)]">
        {settingRow(
          "dailyGoal",
          t.newWordsGoal,
          t.goalUnit(dailyGoal),
          t.dailyGoalDesc,
          DAILY_GOAL_OPTIONS.map((goal) => (
            <button
              key={goal}
              type="button"
              disabled={save.isPending}
              aria-pressed={goal === dailyGoal}
              aria-label={t.goalAria(goal)}
              onClick={() => chooseGoal(goal)}
              className={optionClass(goal === dailyGoal)}
            >
              {t.goalUnit(goal)}
            </button>
          )),
        )}

        {settingRow(
          "cardsGoal",
          t.cardsGoalSetting,
          `${cardsGoal} ${t.cardsUnit}`,
          t.cardsGoalDesc,
          [10, 20, 30, 50, 100].map((goal) => (
            <button
              key={goal}
              type="button"
              disabled={save.isPending}
              aria-pressed={goal === cardsGoal}
              aria-label={t.cardsGoalAria(0, goal)}
              onClick={() => chooseCardsGoal(goal)}
              className={optionClass(goal === cardsGoal)}
            >
              {goal}
            </button>
          )),
        )}

        {settingRow(
          "sounds",
          t.sounds,
          sounds ? t.on : t.off,
          t.soundsDesc,
          switchControl(t.sounds, sounds, save.isPending, toggleSounds),
        )}

        {direction === "zh" &&
          settingRow(
            "toneColours",
            t.toneColours,
            toneColours ? t.on : t.off,
            t.toneColoursDesc,
            switchControl(t.toneColours, toneColours, save.isPending, toggleToneColours),
          )}

        {direction === "ja" &&
          settingRow(
            "cardFront",
            t.cardFrontJa,
            cardFrontValue,
            t.cardFrontJaDesc,
            <>
              {checkboxRow(t.showKana, cardFront.ja.kana, cardFront.ja.kana && !cardFront.ja.romaji, () =>
                toggleCardFront("ja", "kana"),
              )}
              {checkboxRow(t.showPronunciation, cardFront.ja.pronunciation, false, () =>
                toggleCardFront("ja", "pronunciation"),
              )}
              {checkboxRow(t.showRomaji, cardFront.ja.romaji, cardFront.ja.romaji && !cardFront.ja.kana, () =>
                toggleCardFront("ja", "romaji"),
              )}
            </>,
          )}

        {direction === "zh" &&
          settingRow(
            "cardFront",
            t.cardFrontZh,
            cardFrontValue,
            t.cardFrontZhDesc,
            <>
              {checkboxRow(t.showPronunciation, cardFront.zh.pronunciation, false, () =>
                toggleCardFront("zh", "pronunciation"),
              )}
              {checkboxRow(t.showHanzi, cardFront.zh.hanzi, cardFront.zh.hanzi && !cardFront.zh.pinyin, () =>
                toggleCardFront("zh", "hanzi"),
              )}
              {checkboxRow(t.showPinyin, cardFront.zh.pinyin, cardFront.zh.pinyin && !cardFront.zh.hanzi, () =>
                toggleCardFront("zh", "pinyin"),
              )}
            </>,
          )}

        {settingRow(
          "language",
          t.language,
          language === "zh" ? "中文" : "日本語",
          t.languageDesc,
          (
            [
              { value: "zh", label: "中文" },
              { value: "ja", label: "日本語" },
            ] as const
          ).map((option) => (
            <button
              key={option.value}
              type="button"
              disabled={save.isPending}
              aria-pressed={option.value === language}
              aria-label={option.label}
              onClick={() => chooseLanguage(option.value)}
              className={optionClass(option.value === language)}
            >
              {option.label}
            </button>
          )),
        )}
      </div>

      {saveError && (
        <p role="alert" className="pb-4 text-sm font-medium text-[#e5484d]">
          {saveError}
        </p>
      )}
    </>
  );
  if (embedded) return <div>{body}</div>;
  return (
    <div
      className="fixed inset-0 z-20 flex items-end justify-center bg-black/60 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={t.settings}
      onClick={onClose}
    >
      <div
        className="max-h-[92dvh] w-full max-w-xl overflow-y-auto rounded-t-3xl bg-[var(--surface)] px-5 pb-safe pt-4 text-[var(--text)] sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        {body}
      </div>
    </div>
  );
}

/* ------------------------- Navigation / pages ------------------------- */

type NavKind = "home" | "review" | "spelling" | "pinyin" | "dictionary" | "me";
const NAV_ITEMS: { kind: NavKind; icon: typeof Home }[] = [
  { kind: "home", icon: Home },
  { kind: "review", icon: RotateCcw },
  { kind: "spelling", icon: Keyboard },
  { kind: "pinyin", icon: Languages },
  { kind: "dictionary", icon: BookMarked },
  { kind: "me", icon: User },
];

function navLabel(t: Strings, kind: NavKind): string {
  return kind === "home"
    ? t.navHome
    : kind === "review"
      ? t.navReview
      : kind === "spelling"
        ? t.spelling
        : kind === "pinyin"
          ? t.navPinyin
          : kind === "dictionary"
            ? t.dictionary
            : t.navProfileSettings;
}
function navLabelShort(t: Strings, kind: NavKind): string {
  return kind === "spelling" ? t.navSpellingShort : kind === "me" ? t.navMe : navLabel(t, kind);
}
function navView(kind: NavKind): View {
  return { kind };
}
function navActive(view: View, kind: NavKind): boolean {
  return view.kind === kind;
}

function Sidebar({
  view,
  auth,
  t,
  showPinyin,
  onOpen,
}: {
  view: View;
  auth: AuthState;
  t: Strings;
  /** 拼音 entry only while learning Chinese (HSK book). */
  showPinyin: boolean;
  onOpen: (v: View) => void;
}) {
  const user = auth.user;
  const displayName = auth.profile.nickname || user?.name || t.login;
  const profileActive = view.kind === "me";
  return (
    <aside className="fixed inset-y-0 left-0 z-10 hidden w-[248px] flex-col border-r border-[var(--border)] bg-[var(--sidebar)] px-5 py-7 lg:flex">
      <button type="button" onClick={() => onOpen({ kind: "home" })} aria-label="Tango" className="self-start px-1">
        <Logo />
      </button>
      <nav aria-label="Tango" className="mt-10 flex flex-col gap-1.5">
        {NAV_ITEMS.filter((item) => item.kind !== "me" && (showPinyin || item.kind !== "pinyin")).map((item) => {
          const active = navActive(view, item.kind);
          const Icon = item.icon;
          return (
            <button
              key={item.kind}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onOpen(navView(item.kind))}
              className={`nav-item flex items-center gap-3 rounded-2xl px-4 py-3.5 text-left text-sm font-semibold ${
                active
                  ? "nav-item-active bg-[#779be7] text-white"
                  : "text-[var(--dim)] hover:bg-[var(--nav-hover)] hover:text-[var(--text)]"
              }`}
            >
              <Icon size={19} aria-hidden="true" className="nav-icon" />
              {navLabel(t, item.kind)}
            </button>
          );
        })}
      </nav>
      {/* User entry pinned to the sidebar bottom (Figma): blends into
          the sidebar background, blue tint only on hover (ring when
          active), with profile picture, name, 查看个人资料 and chevron. */}
      <button
        type="button"
        aria-current={profileActive ? "page" : undefined}
        aria-label={`${displayName}，${t.viewProfile}`}
        onClick={() => onOpen({ kind: "me" })}
        className={`nav-item mt-auto flex w-full items-center gap-2.5 rounded-2xl bg-[var(--sidebar)] px-3.5 py-3.5 text-left hover:bg-[var(--accent-tint)] ${
          profileActive ? "ring-2 ring-[#779be7]" : ""
        }`}
      >
        {user ? (
          <UserAvatar auth={auth} size={48} />
        ) : auth.status === "checking" ? (
          <span
            aria-hidden="true"
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#d8b285]"
          >
            <span className="h-5 w-5 animate-spin rounded-full border-2 border-white/70 border-t-transparent" />
          </span>
        ) : (
          <span
            aria-hidden="true"
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#d8b285] text-white"
          >
            <User size={24} />
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold text-[var(--text)]">{displayName}</span>
          <span className="mt-0.5 block truncate whitespace-nowrap text-sm text-[var(--dim)]">{t.viewProfile}</span>
        </span>
        <ChevronRight size={20} aria-hidden="true" className="shrink-0 text-[var(--dim)]" />
      </button>
    </aside>
  );
}

function BottomNav({
  view,
  t,
  showPinyin,
  onOpen,
}: {
  view: View;
  t: Strings;
  showPinyin: boolean;
  onOpen: (v: View) => void;
}) {
  const items = NAV_ITEMS.filter((item) => showPinyin || item.kind !== "pinyin");
  return (
    <nav
      aria-label="Tango"
      className="fixed inset-x-3 bottom-3 z-10 rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-[0_14px_36px_rgba(78,111,174,0.18)] lg:hidden"
      style={{ marginBottom: "env(safe-area-inset-bottom)" }}
    >
      <div className={`grid px-1.5 py-1.5 ${items.length > 5 ? "grid-cols-6" : "grid-cols-5"}`}>
        {items.map((item) => {
          const active = navActive(view, item.kind);
          const Icon = item.icon;
          return (
            <button
              key={item.kind}
              type="button"
              aria-current={active ? "page" : undefined}
              aria-label={navLabel(t, item.kind)}
              onClick={() => onOpen(navView(item.kind))}
              className={`bottom-nav-item flex min-h-14 flex-col items-center justify-center gap-0.5 rounded-xl py-2 text-xs font-semibold ${
                active ? "bottom-nav-active bg-[var(--accent-tint)] text-[var(--accent-deep)]" : "text-[var(--dim)]"
              }`}
            >
              <Icon size={21} aria-hidden="true" className="nav-icon" />
              {navLabelShort(t, item.kind)}
            </button>
          );
        })}
      </div>
    </nav>
  );
}

const TONE_COLOURS = ["", "#d92d20", "#e8930c", "#1d9e63", "#779be7", "#8a8fa3"];

/** Hanzi coloured per tone (HSK), or plain when the setting is off. */
function ToneHanzi({ word, coloured }: { word: Word; coloured: boolean }) {
  if (!coloured || word.direction !== "zh") return <>{word.headword}</>;
  const tones = hanziTones(word.reading, word.headword);
  if (!tones) return <>{word.headword}</>;
  return (
    <>
      {[...word.headword].map((ch, i) => (
        <span key={i} style={{ color: TONE_COLOURS[tones[i] ?? 5] }}>
          {ch}
        </span>
      ))}
    </>
  );
}

function greeting(t: Strings): string {
  const hour = new Date().getHours();
  return hour < 12 ? t.greetingMorning : hour < 18 ? t.greetingAfternoon : t.greetingEvening;
}

function dateLine(lang: UiLanguage): string {
  return new Intl.DateTimeFormat(lang === "ja" ? "ja-JP" : "zh-CN", {
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(new Date());
}

/* ------------------------------ Pinyin ------------------------------ */
/*
 * 拼音 chart for the Chinese direction, modelled on the Duolingo
 * pinyin screen the user shared (inspiration only): centred header,
 * one big chunky start button, then 声调 / 声母 / 韵母 sections of
 * tappable tiles, each with a mastery bar under its label. Tapping a
 * tile plays its recording; 开始学拼音 runs a 10-question
 * hear-and-choose round whose answers fill the tile bars (persisted
 * in the synced store via api.recordPinyin).
 */

const PINYIN_ROUND_SIZE = 10;

function PinyinTile({
  item,
  sub,
  progress,
  t,
  onPlay,
}: {
  item: PinyinItem;
  sub: string;
  progress: PinyinProgress;
  t: Strings;
  onPlay: (item: PinyinItem) => void;
}) {
  const mastery = pinyinMastery(progress, item.id);
  return (
    <button
      type="button"
      onClick={() => onPlay(item)}
      aria-label={t.pinyinTileAria(item.label, Math.round(mastery * 100))}
      className="pinyin-tile flex min-h-[76px] flex-col items-center justify-center gap-0.5 rounded-2xl border-2 border-[var(--border)] bg-[var(--surface)] px-1 py-2.5"
    >
      <span className="text-lg font-semibold leading-tight text-[var(--text)]">{item.label}</span>
      <span className="text-xs leading-tight text-[var(--faint)]">{sub}</span>
      <span
        aria-hidden="true"
        className="mt-1.5 h-1.5 w-4/5 overflow-hidden rounded-full bg-[var(--progress-track)]"
      >
        <span
          className="progress-fill block h-full rounded-full bg-[#38b6e3]"
          style={{ width: `${mastery * 100}%` }}
        />
      </span>
    </button>
  );
}

function PinyinSection({
  title,
  desc,
  rows,
  progress,
  t,
  onPlay,
  subFor,
}: {
  title: string;
  desc: string;
  rows: PinyinItem[][];
  progress: PinyinProgress;
  t: Strings;
  onPlay: (item: PinyinItem) => void;
  subFor: (item: PinyinItem) => string;
}) {
  return (
    <section aria-label={title} className="border-t border-[var(--border)] py-7">
      <h2 className="text-xl font-bold tracking-tight">{title}</h2>
      <p className="mt-1 text-[15px] text-[var(--ink-2)]">{desc}</p>
      <div className="mt-5 flex flex-col gap-2.5">
        {rows.map((row, i) => (
          <div
            key={i}
            className="grid gap-2.5"
            style={{ gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))` }}
          >
            {row.map((item) => (
              <PinyinTile
                key={item.id}
                item={item}
                sub={subFor(item)}
                progress={progress}
                t={t}
                onPlay={onPlay}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

function PinyinView({
  data,
  today,
  t,
  theme,
  onThemeChange,
}: {
  data: Overview;
  today: string;
  t: Strings;
  theme: Appearance;
  onThemeChange: (t: Appearance | null) => void;
}) {
  const queryClient = useQueryClient();
  // Local copy so tile bars update instantly; the mutation persists
  // to the synced store and the overview refetch reconciles.
  const [progress, setProgress] = useState<PinyinProgress>(data.pinyin);
  useEffect(() => setProgress(data.pinyin), [data.pinyin]);
  const [playingId, setPlayingId] = useState<string | null>(null);

  const record = useMutation({
    mutationFn: (args: { id: string; correct: boolean }) => api.recordPinyin(args),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["overview", today] }),
  });

  const play = useCallback((item: PinyinItem) => {
    setPlayingId(item.id);
    void playPinyinItem(item);
    window.setTimeout(() => setPlayingId((id) => (id === item.id ? null : id)), 900);
  }, []);

  /* Practice round state */
  const [mode, setMode] = useState<"chart" | "practice" | "done">("chart");
  const [question, setQuestion] = useState<PinyinQuestion | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [answered, setAnswered] = useState(0);
  const [score, setScore] = useState(0);

  const nextQuestion = useCallback(
    (from: PinyinProgress, excludeId?: string) => {
      const q = buildPinyinQuestion(from, Math.random, excludeId);
      setQuestion(q);
      setPicked(null);
      play(q.answer);
    },
    [play],
  );

  const startRound = () => {
    primeSound();
    setAnswered(0);
    setScore(0);
    setMode("practice");
    nextQuestion(progress);
  };

  const pick = (item: PinyinItem) => {
    if (!question || picked) return;
    const correct = item.id === question.answer.id;
    setPicked(item.id);
    setAnswered((n) => n + 1);
    if (correct) {
      setScore((n) => n + 1);
      playCorrectSound();
    }
    setProgress((prev) => applyPinyinResult(prev, question.answer.id, correct));
    record.mutate({ id: question.answer.id, correct });
    play(question.answer);
  };

  const advance = () => {
    if (!question) return;
    if (answered >= PINYIN_ROUND_SIZE) {
      setMode("done");
      playCelebrationSound();
    } else {
      nextQuestion(progress, question.answer.id);
    }
  };

  const mastered = pinyinMasteredCount(progress);

  if (mode !== "chart") {
    const done = mode === "done";
    return (
      <main className={pageMainClass}>
        <div className="mx-auto w-full max-w-xl">
          <div className="flex items-center justify-between gap-4">
            <h1 className="text-2xl font-bold tracking-tight">{t.pinyinPracticeTitle}</h1>
            <AppearanceToggle data={data} today={today} t={t} theme={theme} onThemeChange={onThemeChange} />
          </div>

          {done ? (
            <div className="mt-10 flex flex-col items-center text-center">
              <span className="correct-celebrate flex h-20 w-20 items-center justify-center rounded-full bg-[#38b6e3] text-white">
                <Check size={40} aria-hidden="true" />
              </span>
              <p className="mt-6 text-xl font-bold">{t.pinyinRoundDone}</p>
              <p className="mt-2 text-[15px] tabular-nums text-[var(--ink-2)]">
                {t.pinyinScore(score, PINYIN_ROUND_SIZE)} ·{" "}
                {t.pinyinOverall(mastered, PINYIN_ITEMS.length)}
              </p>
              <button
                type="button"
                onClick={startRound}
                className="btn-3d pinyin-cta mt-8 flex h-14 w-full items-center justify-center rounded-2xl bg-[#38b6e3] text-base font-bold uppercase tracking-wide text-white"
              >
                {t.againRound}
              </button>
              <button
                type="button"
                onClick={() => setMode("chart")}
                className="btn-3d-soft mt-3 flex h-14 w-full items-center justify-center rounded-2xl border border-[var(--border)] bg-[var(--surface)] text-base font-bold text-[var(--text)]"
              >
                {t.pinyinBackToChart}
              </button>
            </div>
          ) : question ? (
            <>
              <div
                className="mt-6 h-3 overflow-hidden rounded-full bg-[var(--progress-track)]"
                role="progressbar"
                aria-label={t.pinyinProgressAria(answered, PINYIN_ROUND_SIZE)}
                aria-valuenow={answered}
                aria-valuemin={0}
                aria-valuemax={PINYIN_ROUND_SIZE}
              >
                <div
                  className="progress-fill h-full rounded-full bg-[#38b6e3]"
                  style={{ width: `${(answered / PINYIN_ROUND_SIZE) * 100}%` }}
                />
              </div>
              <p className="mt-8 text-center text-lg font-semibold">{t.pinyinPracticePrompt}</p>
              <div className="mt-5 flex justify-center">
                <button
                  type="button"
                  onClick={() => play(question.answer)}
                  aria-label={t.pinyinReplay}
                  className={`speaker-btn flex h-24 w-24 items-center justify-center rounded-full bg-[#38b6e3] text-white shadow-[0_6px_0_#1d8fc1] transition-transform active:translate-y-1 ${playingId === question.answer.id ? "speaker-playing" : ""}`}
                >
                  <Volume2 size={44} aria-hidden="true" />
                </button>
              </div>
              <p className="mt-3 text-center text-sm text-[var(--dim)]">{t.pinyinReplay}</p>

              <div
                className={`mt-8 grid gap-3 ${question.options.length > 4 ? "grid-cols-5" : "grid-cols-2"}`}
                role="group"
                aria-label={t.pinyinPracticePrompt}
              >
                {question.options.map((item) => {
                  const isAnswer = item.id === question.answer.id;
                  const isPicked = picked === item.id;
                  const stateClass = !picked
                    ? "border-[var(--border)] bg-[var(--surface)]"
                    : isAnswer
                      ? "correct-celebrate border-[#58cc02] bg-[#e8f9dc] text-[#3d8f01]"
                      : isPicked
                        ? "spelling-shake border-[#e5484d] bg-[#fdecec] text-[#b3261e]"
                        : "border-[var(--border)] bg-[var(--surface)] opacity-60";
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={picked != null}
                      onClick={() => pick(item)}
                      className={`pinyin-tile flex min-h-16 flex-col items-center justify-center gap-0.5 rounded-2xl border-2 px-2 py-3 ${stateClass}`}
                    >
                      <span className="text-xl font-semibold leading-tight">{item.label}</span>
                      {picked && (
                        <span className="text-xs leading-tight opacity-80">
                          {item.section === "tones"
                            ? `${item.sub} · ${t.pinyinToneNames[Number(item.id.slice(5)) - 1] ?? ""}`
                            : item.sub}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              <div aria-live="polite" className="mt-6 min-h-14">
                {picked && (
                  <>
                    <p
                      className={`text-center text-base font-bold ${
                        picked === question.answer.id ? "text-[#3d8f01]" : "text-[#b3261e]"
                      }`}
                    >
                      {picked === question.answer.id
                        ? t.correct
                        : t.pinyinWrong(question.answer.label)}
                    </p>
                    <button
                      type="button"
                      onClick={advance}
                      className="btn-3d pinyin-cta mt-3 flex h-14 w-full items-center justify-center rounded-2xl bg-[#38b6e3] text-base font-bold uppercase tracking-wide text-white"
                    >
                      {answered >= PINYIN_ROUND_SIZE ? t.complete : t.next}
                    </button>
                  </>
                )}
              </div>
              <button
                type="button"
                onClick={() => setMode("chart")}
                className="mx-auto mt-2 block min-h-11 px-4 text-sm font-semibold text-[var(--dim)]"
              >
                {t.pinyinExit}
              </button>
            </>
          ) : null}
        </div>
      </main>
    );
  }

  return (
    <main className={pageMainClass}>
      <div className="mx-auto w-full max-w-3xl">
        <div className="flex justify-end">
          <AppearanceToggle data={data} today={today} t={t} theme={theme} onThemeChange={onThemeChange} />
        </div>
        <div className="pb-8 pt-2 text-center">
          <h1 className="text-3xl font-bold tracking-tight md:text-4xl">{t.pinyinTitle}</h1>
          <p className="mx-auto mt-3 max-w-md text-[15px] leading-relaxed text-[var(--ink-2)]">
            {t.pinyinSub}
          </p>
          <p className="mt-2 text-sm tabular-nums text-[var(--dim)]">
            {t.pinyinOverall(mastered, PINYIN_ITEMS.length)}
          </p>
          <button
            type="button"
            onClick={startRound}
            className="btn-3d pinyin-cta mt-6 flex h-14 w-full items-center justify-center rounded-2xl bg-[#38b6e3] text-base font-bold uppercase tracking-[0.08em] text-white"
          >
            {t.pinyinStart}
          </button>
        </div>

        <PinyinSection
          title={t.pinyinTones}
          desc={t.pinyinTonesDesc}
          rows={[PINYIN_TONES]}
          progress={progress}
          t={t}
          onPlay={play}
          subFor={(item) =>
            `${t.pinyinToneNames[Number(item.id.slice(5)) - 1] ?? ""} · ${item.sub}`
          }
        />
        <PinyinSection
          title={t.pinyinInitials}
          desc={t.pinyinInitialsDesc}
          rows={PINYIN_INITIAL_ROWS}
          progress={progress}
          t={t}
          onPlay={play}
          subFor={(item) => item.sub}
        />
        <PinyinSection
          title={t.pinyinFinals}
          desc={t.pinyinFinalsDesc}
          rows={PINYIN_FINAL_ROWS}
          progress={progress}
          t={t}
          onPlay={play}
          subFor={(item) => item.sub}
        />
      </div>
    </main>
  );
}

function MeView({
  data,
  today,
  auth,
  t,
  lang,
  theme,
  onThemeChange,
  onLanguageChange,
}: {
  data: Overview;
  today: string;
  auth: AuthState;
  t: Strings;
  lang: UiLanguage;
  theme: Appearance;
  onThemeChange: (t: Appearance | null) => void;
  onLanguageChange: (l: UiLanguage | null) => void;
}) {
  const [accountOpen, setAccountOpen] = useState(false);
  const user = auth.user;
  const displayName = auth.profile.nickname || user?.name || t.guestName;
  const syncText =
    auth.status === "syncing"
      ? t.syncing
      : auth.status === "synced"
        ? t.synced
        : auth.status === "error"
          ? t.syncFail
          : user
            ? ""
            : t.guestDesc;
  const studyDays = data.activity.filter((d) => d.reviews > 0).length;
  return (
    <main className={pageMainClass}>
      <PageHeader
        title={t.profileTitle}
        data={data}
        today={today}
        t={t}
        theme={theme}
        onThemeChange={onThemeChange}
      />
      {/* Figma profile/settings: narrower centred profile card on the
          left, 学习偏好 divide-y rows card on the right. */}
      <div className="mt-8 grid items-start gap-5 lg:grid-cols-[minmax(280px,5fr)_7fr]">
        <section
          aria-label={t.account}
          className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-6 py-8 text-center shadow-[var(--panel-shadow)]"
        >
          <div className="flex justify-center">
            {user ? (
              <UserAvatar auth={auth} size={96} />
            ) : (
              <span
                aria-hidden="true"
                className="flex h-24 w-24 shrink-0 items-center justify-center rounded-full bg-[#d8b285] text-white"
              >
                <User size={42} />
              </span>
            )}
          </div>
          <p className="mt-4 truncate text-2xl font-bold tracking-tight">{displayName}</p>
          <p className="mt-1.5 text-sm text-[var(--dim)]">{t.learningDaysLine(studyDays)}</p>
          {user?.email && <p className="mt-1 truncate text-sm text-[var(--dim)]">{user.email}</p>}
          <p className="mt-1 text-sm text-[var(--dim)]" role="status">
            {syncText}
            {user?.provider === "github"
              ? t.providerAccount("GitHub")
              : user?.provider === "discord"
                ? t.providerAccount("Discord")
                : ""}
          </p>
          <button
            type="button"
            onClick={() => setAccountOpen(true)}
            className={
              user
                ? "mt-6 inline-flex items-center justify-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-6 py-3 text-sm font-semibold text-[var(--text)] transition-colors hover:bg-[var(--surface-2)]"
                : "btn-3d mt-6 inline-flex items-center justify-center gap-2 rounded-full bg-[#779be7] px-6 py-3 font-bold text-white"
            }
          >
            {user ? t.editProfile : t.loginSync}
          </button>
          {user && (
            <div>
              <button
                type="button"
                onClick={() => void signOut()}
                className="mt-3 inline-flex items-center justify-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium text-[var(--dim)] transition-colors hover:text-[var(--text)]"
              >
                <LogOut size={15} aria-hidden="true" />
                {t.signOut}
              </button>
            </div>
          )}
        </section>
        <section
          aria-label={t.settings}
          className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-6 py-2 shadow-[var(--panel-shadow)] md:px-8"
        >
          <h2 className="flex items-center gap-2.5 border-b border-[var(--border)] pb-5 pt-6 text-lg font-semibold tracking-tight">
            <Settings size={20} aria-hidden="true" className="text-[var(--dim)]" />
            {t.learningPrefs}
          </h2>
          <SettingsPanel
            data={data}
            today={today}
            t={t}
            lang={lang}
            embedded
            onClose={() => {}}
            onLanguageChange={onLanguageChange}
          />
        </section>
      </div>
      {accountOpen && <AccountSheet auth={auth} t={t} onClose={() => setAccountOpen(false)} />}
    </main>
  );
}

/** Due reviews: learning words + review words whose due time passed. */
function dueReviews(data: Overview): Word[] {
  const now = Date.now();
  const due = data.partitions.review.filter((w) => w.dueAt && new Date(w.dueAt).getTime() <= now);
  return [...data.partitions.learning, ...due].sort(
    (a, b) => (a.dueAt ? new Date(a.dueAt).getTime() : 0) - (b.dueAt ? new Date(b.dueAt).getTime() : 0),
  );
}

function deckFor(data: Overview, partition: PartitionKey): Word[] {
  if (partition === "new") return data.partitions.new;
  if (partition === "learning") return dueReviews(data);
  if (partition === "mixed") {
    // 今日学习计划： due reviews interleaved with today's new words
    // (review, new, review, new…), so new vocabulary is always
    // introduced while any is available — never a review-only deck.
    return interleaveSession(dueReviews(data), data.partitions.new);
  }
  if (partition === "unlimited") {
    // Whole-book queue is built in DeckView from api.getBookWords()
    // (queued words are not in the overview); counts only here.
    return interleaveSession(dueReviews(data), data.partitions.new);
  }
  return [...data.partitions.review].sort(
    (a, b) => (a.dueAt ? new Date(a.dueAt).getTime() : Infinity) - (b.dueAt ? new Date(b.dueAt).getTime() : Infinity),
  );
}

function ReviewView({
  data,
  today,
  t,
  theme,
  onThemeChange,
  onOpen,
}: {
  data: Overview;
  today: string;
  t: Strings;
  theme: Appearance;
  onThemeChange: (t: Appearance | null) => void;
  onOpen: (v: View) => void;
}) {
  const direction = bookDirection(data.settings.currentBook);
  const due = deckFor(data, "learning");
  const mistakesCount = [
    ...data.partitions.new,
    ...data.partitions.learning,
    ...data.partitions.review,
    ...data.partitions.mastered,
  ].filter((w) => w.unknownCount + w.fuzzyCount > 0).length;
  return (
    <main className={pageMainClass}>
      <PageHeader
        title={t.reviewTitle}
        data={data}
        today={today}
        t={t}
        theme={theme}
        onThemeChange={onThemeChange}
      />
      <div className="mt-7 flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={due.length === 0}
          aria-label={due.length === 0 ? t.reviewNoneAria : t.reviewAria(due.length)}
          onClick={() => onOpen({ kind: "deck", partition: "learning", autoStart: true })}
          className="btn-3d flex items-center gap-2 rounded-full bg-[#779be7] px-7 py-3.5 font-bold text-white disabled:opacity-45"
        >
          {t.reviewCardsBtn(due.length)}
          <ArrowRight size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label={t.mistakesAria(mistakesCount)}
          onClick={() => onOpen({ kind: "wordList", list: "mistakes" })}
          className="flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-6 py-3.5 font-semibold text-[var(--text-2)]"
        >
          <NotebookPen size={17} aria-hidden="true" />
          {t.mistakes} · {t.wordsUnit(mistakesCount)}
        </button>
      </div>

      {due.length === 0 ? (
        <EmptyState
          title={t.reviewNone}
          hint={t.emptyReviewHint}
          primaryLabel={t.startLearning}
          onPrimary={() => onOpen({ kind: "deck", partition: "mixed" })}
          secondaryLabel={mistakesCount > 0 ? `${t.mistakes} · ${t.wordsUnit(mistakesCount)}` : t.dictionary}
          onSecondary={() =>
            onOpen(mistakesCount > 0 ? { kind: "wordList", list: "mistakes" } : { kind: "dictionary" })
          }
        />
      ) : (
        <ul className="mt-6 divide-y divide-[var(--border)] rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-6 shadow-[var(--panel-shadow)]">
          {due.map((w) => (
            <li key={w.id} className="flex items-center gap-4 py-4">
              <span className="min-w-0 flex-1">
                <span className={`${wordFont(direction)} block truncate text-xl font-semibold leading-snug text-[var(--text)]`} lang={direction === "ja" ? "ja" : "zh-CN"}>
                  {w.reading}
                  {w.headword !== w.reading && (
                    <span className="ml-2.5 text-base font-medium text-[var(--dim)]">{w.headword}</span>
                  )}
                </span>
                <span className={`${meaningFont(direction)} mt-0.5 block truncate text-[15px] text-[var(--dim)]`} lang={direction === "ja" ? "zh-CN" : "ja"}>
                  {w.meaning}
                </span>
              </span>
              <span className="shrink-0 rounded-full bg-[var(--orange-badge-bg)] px-3 py-1 text-xs font-semibold text-[var(--orange-badge-text)]">
                {t.badgeDue}
              </span>
              <FavouriteButton word={w} favourite={data.favourites.includes(`${w.book}:${w.id}`)} t={t} />
              <button
                type="button"
                aria-label={t.speakAria(w.reading)}
                onClick={() => playWordAudio(w)}
                className="speaker-btn flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-tint)] text-[var(--accent-deep)]"
              >
                <Volume2 size={18} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

/* ------------------------------- Word lists ------------------------------- */

// Where a studied word sits on the memory curve, as shown in 已学词.
const STUDY_STATUS: Record<"learning" | "review" | "mastered", { chipClass: string }> = {
  learning: { chipClass: "bg-[var(--tile-amber)] text-[var(--tile-amber-text)]" },
  review: { chipClass: "bg-[var(--tile-lav)] text-[var(--tile-lav-text)]" },
  mastered: { chipClass: "bg-[var(--accent-tint)] text-[var(--accent-deep)]" },
};
const statusLabel = (t: Strings, status: StudyStatus) =>
  status === "learning" ? t.statusLearning : status === "review" ? t.statusReview : t.statusMastered;

type StudyStatus = keyof typeof STUDY_STATUS;

/*
 * A plain browsable list — no flashcards. 已学词 shows everything
 * studied in the current book so far （复习中 + 记忆中 + 已掌握， i.e.
 * every word graded at least once), filterable by status — mastered
 * words live there, so they need no separate entry. 错词本 shows every
 * word ever graded 不认识 or 模糊， sorted by total misses （不认识 +
 * 模糊） descending so the most-troublesome words come first, wherever
 * they sit on the memory curve now. Both are searchable, since the
 * lists only grow, and each row can play the word's recording.
 */
function WordListView({
  list,
  data,
  today,
  t,
  theme,
  onThemeChange,
  onOpen,
}: {
  list: "studied" | "mistakes" | "favourites";
  data: Overview;
  today: string;
  t: Strings;
  theme: Appearance;
  onThemeChange: (t: Appearance | null) => void;
  onOpen: (v: View) => void;
}) {
  const direction = bookDirection(data.settings.currentBook);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StudyStatus | "all">("all");
  const isStudied = list === "studied";
  const isFavourites = list === "favourites";
  const title = isFavourites ? t.favourites : isStudied ? t.studied : t.mistakes;
  // 收藏 spans every book, so its words load through the API (only
  // the books that actually have favourites are fetched).
  const favouritesQuery = useQuery({
    queryKey: ["favourites", data.favourites.join(",")],
    queryFn: () => api.listFavourites(),
    enabled: isFavourites,
  });
  const allWords = useMemo<Word[]>(() => {
    if (isFavourites) return favouritesQuery.data ?? [];
    if (isStudied) {
      return [
        ...data.partitions.learning,
        ...data.partitions.review,
        ...data.partitions.mastered,
      ];
    }
    // 错词本： every word missed at least once, most misses first;
    // ties break toward more 不认识， then book order.
    return [
      ...data.partitions.new,
      ...data.partitions.learning,
      ...data.partitions.review,
      ...data.partitions.mastered,
    ]
      .filter((w) => w.unknownCount + w.fuzzyCount > 0)
      .sort(
        (a, b) =>
          b.unknownCount + b.fuzzyCount - (a.unknownCount + a.fuzzyCount) ||
          b.unknownCount - a.unknownCount ||
          a.id - b.id,
      );
  }, [data, isStudied, isFavourites, favouritesQuery.data]);
  const statusCounts = useMemo(() => {
    const counts: Record<StudyStatus, number> = { learning: 0, review: 0, mastered: 0 };
    for (const w of allWords) {
      if (w.state === "learning" || w.state === "review" || w.state === "mastered") {
        counts[w.state] += 1;
      }
    }
    return counts;
  }, [allWords]);

  const needle = query.trim().toLowerCase();
  const visible = allWords.filter((w) => {
    if (isStudied && statusFilter !== "all" && w.state !== statusFilter) return false;
    if (!needle) return true;
    return (
      w.headword.toLowerCase().includes(needle) ||
      w.reading.toLowerCase().includes(needle) ||
      w.romanization.toLowerCase().includes(needle) ||
      w.meaning.toLowerCase().includes(needle)
    );
  });

  const filterOptions: { value: StudyStatus | "all"; label: string; count: number }[] = [
    { value: "all", label: t.all, count: allWords.length },
    { value: "learning", label: statusLabel(t, "learning"), count: statusCounts.learning },
    { value: "review", label: statusLabel(t, "review"), count: statusCounts.review },
    { value: "mastered", label: statusLabel(t, "mastered"), count: statusCounts.mastered },
  ];

  return (
    <main className={pageMainClass}>
        <PageHeader
          title={isFavourites ? t.favourites : isStudied ? t.learnedTitle : t.mistakes}
          data={data}
          today={today}
          t={t}
          theme={theme}
          onThemeChange={onThemeChange}
        />
        <div className="mt-6 flex flex-wrap gap-2" role="tablist" aria-label={title}>
          {(
            [
              { list: "studied" as const, label: t.studiedTab },
              { list: "mistakes" as const, label: t.mistakesTab },
              {
                list: "favourites" as const,
                label: `${t.favouritesTab} · ${data.favourites.length}`,
              },
            ]
          ).map((tab) => (
            <button
              key={tab.list}
              type="button"
              role="tab"
              aria-selected={list === tab.list}
              onClick={() => onOpen({ kind: "wordList", list: tab.list })}
              className={`rounded-full px-6 py-3 text-sm font-semibold transition-colors ${
                list === tab.list
                  ? "bg-[#779be7] text-white shadow-[0_8px_20px_rgba(119,155,231,0.4)]"
                  : "border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {isFavourites && favouritesQuery.isPending ? (
          <SkeletonRows label={t.dictLoading} />
        ) : allWords.length === 0 ? (
          isFavourites ? (
            <EmptyState
              title={t.emptyFavourites1}
              hint={t.emptyFavourites2}
              primaryLabel={t.emptyFavouritesCta}
              onPrimary={() => onOpen({ kind: "dictionary" })}
              secondaryLabel={t.startLearning}
              onSecondary={() => onOpen({ kind: "deck", partition: "mixed" })}
            />
          ) : isStudied ? (
            <EmptyState
              title={t.emptyStudied1}
              hint={t.emptyStudied2}
              primaryLabel={t.start}
              onPrimary={() => onOpen({ kind: "deck", partition: "mixed" })}
            />
          ) : (
            <EmptyState
              title={t.emptyMistakes1}
              hint={t.emptyMistakes2}
              primaryLabel={t.startLearning}
              onPrimary={() => onOpen({ kind: "deck", partition: "mixed" })}
              secondaryLabel={t.review}
              onSecondary={() => onOpen({ kind: "review" })}
            />
          )
        ) : (
          <>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={t.searchAria(title)}
              placeholder={t.searchPlaceholder(direction)}
              className="mt-5 w-full rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-3 text-[15px] text-[var(--text)] shadow-[var(--panel-shadow)] outline-none placeholder:text-[var(--faint)] focus:border-[#779be7]"
            />
            {list === "mistakes" && (
              <p className="mt-3.5 text-sm text-[var(--dim)]">{t.mistakesSort}</p>
            )}
            {isStudied && (
              <div className="mt-3.5 flex flex-wrap gap-2" role="group" aria-label={t.filterAria}>
                {filterOptions.map((option) => {
                  const selected = statusFilter === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={selected}
                      aria-label={t.filterOnly(option.label, option.count)}
                      onClick={() => setStatusFilter(option.value)}
                      className={`rounded-full px-4 py-3 text-sm font-medium tabular-nums transition-colors ${
                        selected
                          ? "bg-[var(--accent)] text-[var(--on-accent)]"
                          : "bg-[var(--surface)] text-[var(--dim)]"
                      }`}
                    >
                      {option.label} {option.count}
                    </button>
                  );
                })}
              </div>
            )}
            {visible.length === 0 ? (
              <EmptyState
                title={t.noMatch}
                hint={t.dictNoResultHint}
                primaryLabel={t.dictClearSearch}
                onPrimary={() => setQuery("")}
              />
            ) : (
              <ul className="mt-4 divide-y divide-[var(--border)] rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-6 shadow-[var(--panel-shadow)]">
                {visible.map((w) => {
                  const status =
                    w.state === "learning" || w.state === "review" || w.state === "mastered"
                      ? STUDY_STATUS[w.state]
                      : null;
                  return (
                    <li key={`${w.book}:${w.id}`} className="flex items-center gap-3 py-3.5">
                      <span className={`${wordFont(w.direction)} w-24 shrink-0 text-xl leading-snug`} lang={w.direction === "ja" ? "ja" : "zh-CN"}>
                        {w.headword}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-[var(--dim)]">
                          {w.reading} · {w.romanization}
                        </span>
                        <span className="line-clamp-2 text-[15px] leading-snug">{w.meaning}</span>
                        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          {list === "mistakes" && (
                            <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--tile-red)] px-2 py-0.5 text-xs font-medium leading-4 tabular-nums text-[var(--grade-unknown-text)]">
                              {t.mistakesBadge(w.unknownCount + w.fuzzyCount, w.unknownCount, w.fuzzyCount)}
                            </span>
                          )}
                          {isFavourites && (
                            <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--accent-tint)] px-2 py-0.5 text-xs font-semibold leading-4 text-[var(--accent-deep)]">
                              {w.book}
                            </span>
                          )}
                          {status && (
                            <span
                              className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium leading-4 ${status.chipClass}`}
                            >
                              {statusLabel(t, w.state as StudyStatus)}
                            </span>
                          )}
                          <FreqChip book={w.book} freq={w.freq} />
                        </span>
                      </span>
                      <FavouriteButton
                        word={w}
                        favourite={data.favourites.includes(`${w.book}:${w.id}`)}
                        t={t}
                      />
                      <button
                        type="button"
                        aria-label={t.speakAria(w.reading)}
                        onClick={() => playWordAudio(w)}
                        className="speaker-btn flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-tint)] text-[var(--accent-deep)]"
                      >
                        <Volume2 size={18} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
    </main>
  );
}

/* ------------------------------- 词典 ------------------------------- */

/*
 * Dictionary: search ONLY within the bundled JLPT N5-N1 + HSK1-6
 * books. Catalogs lazy-load on first open (api.prepareDictionary);
 * search itself (api.searchDictionary) ranks exact > prefix >
 * contains across headword/reading/romanization/meaning, with
 * hiragana/katakana and tone-insensitive pinyin matching. Rows show
 * book + study-status badges and real audio; tapping expands POS,
 * pitch/tone and the example.
 */
const DICT_RECENT_KEY = "tango-dict-recent";

function DictionaryView({
  data,
  today,
  t,
  theme,
  onThemeChange,
  onOpen,
}: {
  data: Overview;
  today: string;
  t: Strings;
  theme: Appearance;
  onThemeChange: (t: Appearance | null) => void;
  onOpen: (v: View) => void;
}) {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [scope, setScope] = useState<DictionaryScope>("all");
  const [ready, setReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<{ total: number; results: Word[] } | null>(null);
  const [selected, setSelected] = useState<Word | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Recent searches (this device only): the empty search screen is
  // never blank — recents + recommendations, selection over input.
  const [recent, setRecent] = useState<string[]>(() => {
    try {
      const parsed: unknown = JSON.parse(window.localStorage.getItem(DICT_RECENT_KEY) ?? "[]");
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, 8) : [];
    } catch {
      return [];
    }
  });
  const rememberSearch = (raw: string) => {
    const q = raw.trim();
    if (!q) return;
    setRecent((prev) => {
      const next = [q, ...prev.filter((x) => x !== q)].slice(0, 8);
      try {
        window.localStorage.setItem(DICT_RECENT_KEY, JSON.stringify(next));
      } catch {
        // Recents are a nicety; private mode may refuse storage.
      }
      return next;
    });
  };
  const clearRecent = () => {
    setRecent([]);
    try {
      window.localStorage.removeItem(DICT_RECENT_KEY);
    } catch {
      // See rememberSearch.
    }
  };

  // Lazy-load all book catalogs the first time the tab opens;
  // loadAttempt re-runs it from the error state's retry button.
  useEffect(() => {
    let cancelled = false;
    api
      .prepareDictionary()
      .then(() => {
        if (!cancelled) {
          setReady(true);
          setLoadFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 200);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!ready) return;
    if (!debouncedQuery) {
      setResult(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    api
      .searchDictionary({ query: debouncedQuery, scope })
      .then((res) => {
        if (!cancelled) {
          setResult(res);
        }
      })
      .catch(() => {
        if (!cancelled) setResult({ total: 0, results: [] });
      })
      .finally(() => {
        if (!cancelled) setSearching(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ready, debouncedQuery, scope]);

  const scopeOptions: { value: DictionaryScope; label: string }[] = [
    { value: "all", label: t.all },
    { value: "jlpt", label: "JLPT" },
    { value: "hsk", label: "HSK" },
  ];

  // Recommendations for the empty / no-result screens, from words
  // already in the overview (no extra fetch): today's new words,
  // the most-missed words, and favourites in the current book.
  const currentWords = [
    ...data.partitions.new,
    ...data.partitions.learning,
    ...data.partitions.review,
    ...data.partitions.mastered,
  ];
  const recGroups: { label: string; words: Word[] }[] = [
    { label: t.spellingPoolNew, words: data.partitions.new.slice(0, 6) },
    {
      label: t.mistakes,
      words: currentWords
        .filter((w) => w.unknownCount + w.fuzzyCount > 0)
        .sort((a, b) => b.unknownCount + b.fuzzyCount - (a.unknownCount + a.fuzzyCount))
        .slice(0, 6),
    },
    {
      label: t.favourites,
      words: currentWords
        .filter((w) => data.favourites.includes(`${w.book}:${w.id}`))
        .slice(0, 6),
    },
  ].filter((g) => g.words.length > 0);

  const recommended = recGroups.length > 0 && (
    <div className="mt-8 flex flex-col gap-8">
      {recGroups.map((group) => (
        <section key={group.label} aria-label={`${t.dictRecommended} · ${group.label}`}>
          <h2 className="text-base font-semibold tracking-tight text-[var(--ink-1)]">
            {t.dictRecommended} · {group.label}
          </h2>
          <ul className="mt-3 divide-y divide-[var(--border)] rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-6 shadow-[var(--panel-shadow)]">
            {group.words.map((w) => (
              <li key={`${w.book}:${w.id}`}>
                <button
                  type="button"
                  aria-label={t.dictDetailAria(w.headword)}
                  onClick={() => setSelected(w)}
                  className="flex min-h-14 w-full items-center gap-3 py-3 text-left"
                >
                  <span
                    className={`${wordFont(w.direction)} shrink-0 text-xl font-semibold leading-snug text-[var(--ink-1)]`}
                    lang={w.direction === "ja" ? "ja" : "zh-CN"}
                  >
                    {w.headword}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-[var(--ink-3)]">
                      {w.reading}
                      {w.romanization && w.romanization !== w.reading ? ` · ${w.romanization}` : ""}
                    </span>
                    <span className="block truncate text-[15px] text-[var(--ink-2)]">{w.meaning}</span>
                  </span>
                  <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-[var(--faint)]" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );

  if (selected) {
    return (
      <DictionaryDetail
        word={selected}
        data={data}
        today={today}
        t={t}
        theme={theme}
        onThemeChange={onThemeChange}
        onBack={() => setSelected(null)}
      />
    );
  }

  return (
    <main className={pageMainClass}>
      <PageHeader
        title={t.dictionary}
        data={data}
        today={today}
        t={t}
        theme={theme}
        onThemeChange={onThemeChange}
      />
      <div className="relative mt-6">
        <Search
          size={19}
          aria-hidden="true"
          className="pointer-events-none absolute left-5 top-1/2 -translate-y-1/2 text-[var(--faint)]"
        />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") rememberSearch(query);
          }}
          aria-label={t.searchAria(t.dictionary)}
          placeholder={t.dictPlaceholder}
          autoFocus
          className="w-full rounded-full border border-[var(--border)] bg-[var(--surface)] py-3.5 pl-12 pr-12 text-[15px] text-[var(--text)] shadow-[var(--panel-shadow)] outline-none placeholder:text-[var(--faint)] focus:border-[#779be7]"
        />
        {query && (
          <button
            type="button"
            aria-label={t.closeSettings}
            onClick={() => setQuery("")}
            className="absolute right-2 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--accent-tint)]"
          >
            <X size={17} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label={t.dictScopeAria}>
        {scopeOptions.map((option) => {
          const selected = scope === option.value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={selected}
              onClick={() => setScope(option.value)}
              className={`rounded-full px-6 py-3 text-sm font-semibold transition-colors ${
                selected
                  ? "bg-[#779be7] text-white shadow-[0_8px_20px_rgba(119,155,231,0.4)]"
                  : "border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      {!ready && !loadFailed ? (
        <SkeletonRows label={t.dictLoading} />
      ) : loadFailed ? (
        <EmptyState
          title={t.dictLoadFail}
          hint={t.dictLoadHint}
          primaryLabel={t.dictRetry}
          onPrimary={() => {
            setLoadFailed(false);
            setLoadAttempt((n) => n + 1);
          }}
          secondaryLabel={t.backHome}
          onSecondary={() => onOpen({ kind: "home" })}
        />
      ) : !debouncedQuery ? (
        <>
          <p className="mt-8 text-[15px] leading-relaxed text-[var(--ink-2)]">{t.dictEmpty}</p>
          {recent.length > 0 && (
            <section aria-label={t.dictRecent} className="mt-6">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-base font-semibold tracking-tight text-[var(--ink-1)]">{t.dictRecent}</h2>
                <button
                  type="button"
                  onClick={clearRecent}
                  className="flex h-11 items-center rounded-full px-3 text-sm font-semibold text-[var(--accent-deep)]"
                >
                  {t.dictClearRecent}
                </button>
              </div>
              <div className="mt-1 flex flex-wrap gap-2">
                {recent.map((q) => (
                  <button
                    key={q}
                    type="button"
                    aria-label={t.dictRecentAria(q)}
                    onClick={() => setQuery(q)}
                    className="chip-btn flex h-11 items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm font-medium text-[var(--text-2)]"
                  >
                    <Clock size={15} aria-hidden="true" className="text-[var(--faint)]" />
                    {q}
                  </button>
                ))}
              </div>
            </section>
          )}
          {recommended || (
            <EmptyState
              title={t.dictEmpty}
              hint={t.emptyReviewHint}
              primaryLabel={t.startLearning}
              onPrimary={() => onOpen({ kind: "deck", partition: "mixed" })}
            />
          )}
        </>
      ) : searching && !result ? (
        <SkeletonRows label={t.dictLoading} />
      ) : result && result.total === 0 ? (
        <>
          <EmptyState
            title={t.noMatch}
            hint={t.dictNoResultHint}
            primaryLabel={t.dictClearSearch}
            onPrimary={() => setQuery("")}
            secondaryLabel={scope !== "all" ? t.dictScopeAll : undefined}
            onSecondary={scope !== "all" ? () => setScope("all") : undefined}
          />
          {recommended}
        </>
      ) : result ? (
        <>
          <p className="mt-5 text-sm tabular-nums text-[var(--dim)]" role="status">
            {t.dictResultCount(result.results.length, result.total)}
          </p>
          <ul className="mt-3 divide-y divide-[var(--border)] rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-6 shadow-[var(--panel-shadow)]">
            {result.results.map((w) => {
              const key = `${w.book}:${w.id}`;
              const isMistake = w.unknownCount + w.fuzzyCount > 0;
              const statusBadge =
                w.state === "mastered"
                  ? { label: t.statusMastered, chipClass: STUDY_STATUS.mastered.chipClass }
                  : w.state === "learning" || w.state === "review"
                    ? { label: t.statusLearning, chipClass: STUDY_STATUS.learning.chipClass }
                    : null;
              return (
                <li key={key} className="py-3.5">
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      aria-label={t.dictDetailAria(w.headword)}
                      onClick={() => {
                        rememberSearch(debouncedQuery);
                        setSelected(w);
                      }}
                      className="min-w-0 flex-1 text-left"
                    >
                      <span
                        className={`${wordFont(w.direction)} block truncate text-xl font-semibold leading-snug text-[var(--text)]`}
                        lang={w.direction === "ja" ? "ja" : "zh-CN"}
                      >
                        {w.direction === "zh" ? (
                          <ToneHanzi word={w} coloured={data.settings.toneColours} />
                        ) : (
                          w.headword
                        )}
                        <span className="ml-2.5 text-base font-medium text-[var(--dim)]">
                          {w.reading}
                          {w.romanization && w.romanization !== w.reading ? ` · ${w.romanization}` : ""}
                        </span>
                      </span>
                      <span
                        className={`${meaningFont(w.direction)} mt-0.5 line-clamp-2 text-[15px] leading-snug text-[var(--dim)]`}
                        lang={w.direction === "ja" ? "zh-CN" : "ja"}
                      >
                        {w.meaning}
                      </span>
                      <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--accent-tint)] px-2 py-0.5 text-xs font-semibold leading-4 text-[var(--accent-deep)]">
                          {w.book}
                        </span>
                        {statusBadge && (
                          <span className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium leading-4 ${statusBadge.chipClass}`}>
                            {statusBadge.label}
                          </span>
                        )}
                        {isMistake && (
                          <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--tile-red)] px-2 py-0.5 text-xs font-medium leading-4 text-[var(--grade-unknown-text)]">
                            {t.dictMistake}
                          </span>
                        )}
                      </span>
                    </button>
                    <FavouriteButton word={w} favourite={data.favourites.includes(`${w.book}:${w.id}`)} t={t} />
                    <button
                      type="button"
                      aria-label={t.speakAria(w.reading)}
                      onClick={() => playWordAudio(w)}
                      className="speaker-btn flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-tint)] text-[var(--accent-deep)]"
                    >
                      <Volume2 size={18} aria-hidden="true" />
                    </button>
                    <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-[var(--faint)]" />
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
    </main>
  );
}


/**
 * Dictionary detail page (separate page, search state preserved in
 * the parent DictionaryView). Japanese verbs show transitivity
 * （自动词/他动词） prominently plus a conjugation table derived from
 * the POS verb class (src/conjugation.ts); adjectives show their
 * forms. Examples: the deck's own example first, then the same
 * headword's examples from other books, then clearly-labelled
 * template practice sentences built from the conjugated forms
 * (authored templates, not deck data).
 */
function DictionaryDetail({
  word: w,
  data,
  today,
  t,
  theme,
  onThemeChange,
  onBack,
}: {
  word: Word;
  data: Overview;
  today: string;
  t: Strings;
  theme: Appearance;
  onThemeChange: (t: Appearance | null) => void;
  onBack: () => void;
}) {
  const [otherExamples, setOtherExamples] = useState<Word[]>([]);
  useEffect(() => {
    let cancelled = false;
    api
      .searchDictionary({ query: w.headword, scope: "all" })
      .then((res) => {
        if (cancelled) return;
        const seen = new Set([w.example]);
        const extras: Word[] = [];
        for (const candidate of res.results) {
          if (candidate.headword !== w.headword) continue;
          if (candidate.book === w.book && candidate.id === w.id) continue;
          if (!candidate.example || seen.has(candidate.example)) continue;
          seen.add(candidate.example);
          extras.push(candidate);
          if (extras.length >= 2) break;
        }
        setOtherExamples(extras);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [w]);

  const verb = w.direction === "ja" ? parseVerb(w.pos, w.headword, w.reading) : null;
  const verbForms = verb ? conjugateVerb(w.headword, w.reading, verb) : null;
  const adjForms = w.direction === "ja" && !verb ? adjectiveForms(w.headword, w.reading, w.pos) : null;
  const verbKindLabel = verb
    ? verb.kind === "godan"
      ? t.dictVerbGodan
      : verb.kind === "ichidan"
        ? t.dictVerbIchidan
        : verb.kind === "suru"
          ? t.dictVerbSuru
          : t.dictVerbKuru
    : null;
  const transitivityLabel = verb?.transitivity
    ? verb.transitivity === "transitive"
      ? t.dictTransitive
      : verb.transitivity === "intransitive"
        ? t.dictIntransitive
        : t.dictBothTransitive
    : null;
  const isIAdj = /イ形/.test(w.pos);
  const statusLabel =
    w.state === "mastered"
      ? t.statusMastered
      : w.state === "learning" || w.state === "review"
        ? t.statusLearning
        : w.state === "new"
          ? t.newWord
          : t.dictNotStudied;

  // Template practice sentences from conjugated forms (labelled as
  // such in the UI; not deck data). Stative verbs are excluded —
  // 「ありたいです」-style sentences would be wrong.
  const stative = ["ある", "いる", "できる", "わかる", "要る", "いる"];
  const practice: { ja: string; zh: string }[] = [];
  if (verb && verbForms && !stative.includes(w.reading)) {
    const masu = verbForms.find((f) => f.form === "ます形");
    const te = verbForms.find((f) => f.form === "て形");
    if (masu) {
      const tai = `${masu.kanji.replace(/ます$/, "")}たいです`;
      practice.push({ ja: `私は${tai}。`, zh: `我想${w.meaning.split(/[；;，,]/)[0]}。` });
    }
    if (te) practice.push({ ja: `${te.kanji}ください。`, zh: `请${w.meaning.split(/[；;，,]/)[0]}。` });
  } else if (adjForms) {
    practice.push({
      ja: isIAdj ? `とても${w.headword}です。` : `とても${w.headword}です。`,
      zh: `非常${w.meaning.split(/[；;，,]/)[0]}。`,
    });
  }

  const exampleBlock = (example: string, meaning: string, label: string, audioWord?: Word) => (
    <div className="rounded-2xl bg-[var(--surface-2)] px-4 py-3.5">
      <p className="text-xs font-semibold tracking-wide text-[var(--faint)]">{label}</p>
      <p className="mt-1.5 flex items-start gap-2">
        <span className={`${wordFont(w.direction)} min-w-0 flex-1 text-base leading-relaxed`} lang={w.direction === "ja" ? "ja" : "zh-CN"}>
          {example}
        </span>
        {audioWord && (
          <button
            type="button"
            aria-label={t.speakExample}
            onClick={() => playExampleAudio(audioWord)}
            className="speaker-btn flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-tint)] text-[var(--accent-deep)]"
          >
            <Volume2 size={16} aria-hidden="true" />
          </button>
        )}
      </p>
      {meaning && (
        <p className={`${meaningFont(w.direction)} mt-1 text-sm text-[var(--dim)]`} lang={w.direction === "ja" ? "zh-CN" : "ja"}>
          {meaning}
        </p>
      )}
    </div>
  );

  const formsTable = (forms: { form: string; kana: string; kanji: string }[]) => (
    <div className="overflow-hidden rounded-3xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--panel-shadow)]">
      <table className="w-full text-left text-[15px]">
        <tbody className="divide-y divide-[var(--border)]">
          {forms.map((f) => (
            <tr key={f.form}>
              <th scope="row" className="jp-text w-28 px-5 py-3 font-semibold text-[var(--dim)]" lang="ja">
                {f.form}
              </th>
              <td className="jp-text px-2 py-3 font-semibold text-[var(--text)]" lang="ja">
                {f.kanji}
              </td>
              <td className="jp-text px-5 py-3 text-[var(--dim)]" lang="ja">
                {f.kana !== f.kanji ? f.kana : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <main className={pageMainClass}>
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={onBack}
          aria-label={t.dictBack}
          className="flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface)] py-2 pl-3 pr-4 font-semibold text-[var(--text-2)]"
        >
          <ArrowLeft size={18} aria-hidden="true" />
          {t.dictBack}
        </button>
        <AppearanceToggle data={data} today={today} t={t} theme={theme} onThemeChange={onThemeChange} />
      </div>

      <section className="mt-6 rounded-[28px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--panel-shadow)] md:p-8">
        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-1">
            <h1
              className={`${wordFont(w.direction)} text-5xl font-bold leading-tight text-[var(--text)]`}
              lang={w.direction === "ja" ? "ja" : "zh-CN"}
            >
              {w.direction === "zh" ? (
                <ToneHanzi word={w} coloured={data.settings.toneColours} />
              ) : (
                w.headword
              )}
            </h1>
            <p className="mt-2 text-lg text-[var(--dim)]">
              <span className={wordFont(w.direction)} lang={w.direction === "ja" ? "ja" : "zh-CN"}>
                {w.reading}
              </span>
              {w.romanization && w.romanization !== w.reading && (
                <span className="ml-2.5">{w.romanization}</span>
              )}
              {w.direction === "ja" && w.accent && (
                <span className="jp-text ml-2.5" lang="ja">
                  {t.accent} {w.accent}
                </span>
              )}
            </p>
            <p
              className={`${meaningFont(w.direction)} mt-3 text-xl font-semibold leading-snug text-[var(--text)]`}
              lang={w.direction === "ja" ? "zh-CN" : "ja"}
            >
              {w.meaning}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <FavouriteButton word={w} favourite={data.favourites.includes(`${w.book}:${w.id}`)} t={t} />
            <button
              type="button"
              aria-label={t.speakAria(w.reading)}
              onClick={() => playWordAudio(w)}
              className="speaker-btn flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-tint)] text-[var(--accent-deep)]"
            >
              <Volume2 size={20} aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center rounded-full bg-[var(--accent-tint)] px-3 py-1 text-sm font-semibold text-[var(--accent-deep)]">
            {w.book}
          </span>
          {w.pos && (
            <span className="inline-flex items-center rounded-full bg-[var(--surface-2)] px-3 py-1 text-sm font-semibold text-[var(--dim)]">
              {t.dictPos}：{w.pos}
            </span>
          )}
          {transitivityLabel && (
            <span className="inline-flex items-center rounded-full bg-[#779be7] px-4 py-1 text-sm font-semibold text-white">
              {transitivityLabel}
            </span>
          )}
          {verbKindLabel && (
            <span className="inline-flex items-center rounded-full bg-[var(--orange-badge-bg)] px-3 py-1 text-sm font-semibold text-[var(--orange-deep)]">
              {verbKindLabel}
            </span>
          )}
          {!verb && adjForms && (
            <span className="inline-flex items-center rounded-full bg-[var(--orange-badge-bg)] px-3 py-1 text-sm font-semibold text-[var(--orange-deep)]">
              {isIAdj ? t.dictIAdj : t.dictNaAdj}
            </span>
          )}
          <span className="inline-flex items-center rounded-full bg-[var(--surface-2)] px-3 py-1 text-sm font-semibold text-[var(--dim)]">
            {t.dictStatus}：{statusLabel}
          </span>
          {w.direction === "zh" && (
            <span className="inline-flex items-center rounded-full bg-[var(--surface-2)] px-3 py-1 text-sm font-semibold text-[var(--dim)]">
              {t.dictTone}：{w.reading}
            </span>
          )}
        </div>
      </section>

      {verbForms && (
        <section aria-label={t.dictConjugation} className="mt-8">
          <h2 className="text-xl font-semibold tracking-tight">{t.dictConjugation}</h2>
          <div className="mt-3">{formsTable(verbForms)}</div>
        </section>
      )}
      {adjForms && (
        <section aria-label={t.dictAdjForms} className="mt-8">
          <h2 className="text-xl font-semibold tracking-tight">{t.dictAdjForms}</h2>
          <div className="mt-3">{formsTable(adjForms)}</div>
        </section>
      )}

      <section aria-label={t.dictExamples} className="mt-8">
        <h2 className="text-xl font-semibold tracking-tight">{t.dictExamples}</h2>
        <div className="mt-3 flex flex-col gap-3">
          {w.example && exampleBlock(w.example, w.exampleMeaning, `${t.dictBookExample} · ${w.book}`, w)}
          {otherExamples.map((other) =>
            exampleBlock(other.example, other.exampleMeaning, `${t.dictBookExample} · ${other.book}`, other),
          )}
          {practice.map((p) => (
            <div key={p.ja}>{exampleBlock(p.ja, p.zh, t.dictPracticeExample)}</div>
          ))}
          {!w.example && otherExamples.length === 0 && practice.length === 0 && (
            <p className="text-[var(--dim)]">{t.noMatch}</p>
          )}
        </div>
      </section>
    </main>
  );
}


/* ------------------------------ 拼写练习 ------------------------------ */

// Words the spelling practice can draw on: everything studied so far
// （复习中 + 记忆中 + 已掌握）; before anything is studied, today's new
// words, so the mode is usable from the first day.
function spellingPoolFor(data: Overview): Word[] {
  return [
    ...data.partitions.learning,
    ...data.partitions.review,
    ...data.partitions.mastered,
  ];
}

const SPELLING_ROUND_SIZE: SpellingCount = 20;

// Compare typed Japanese leniently about form, strictly about the word:
// whitespace and separators are ignored, and katakana typed for a
// hiragana reading (or vice versa) still counts.
function normalizeJapanese(text: string): string {
  return text
    .trim()
    .replace(/[\s　・〜～~]/g, "")
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

// Compare typed Chinese leniently: hanzi exact, or pinyin without
// tone marks/numbers, spaces or apostrophes (ü may be typed u/v).
function normalizePinyin(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ü/g, "u")
    .replace(/[\s'’·-]/g, "")
    .replace(/[1-5]/g, "");
}

/*
 * 拼写练习： the reverse of a flashcard — the Chinese meaning is shown
 * on the card front and the user types the Japanese word (kanji or
 * kana) on an underline input that sits directly on the card. Nothing
 * pops in or out, so the layout never shifts: the hint and the
 * wrong-answer message live in fixed-height slots, and the footer
 * control keeps the same height in every state. 提示 and 跳过 sit on
 * the card front itself, directly below the typing line, so they
 * stay reachable while the keyboard is up, instead of below the
 * card where the keyboard covers them.
 *
 *   答对 -> checked live as the user types: the moment the input
 *           matches (kanji or kana), a correct-answer chime plays
 *           and the card flips straight to the 解析 back (kanji,
 *           reading, accent/词性， meaning, example), like a
 *           flashcard. No submit button to press.
 *   答错 -> pressing Enter on a wrong answer shakes the input line
 *           and turns it red; the user stays on the front and tries
 *           again. The first attempt is what counts, and a word
 *           missed once comes back at the end of the round.
 *   跳过 -> flips to the 解析 back showing the correct answer, and
 *           the word appears again at the end of this round (once —
 *           skipping it again there finishes it, so a round always
 *           ends).
 *
 * Pure practice: it records study time but never grades words, so the
 * memory curve, partitions and daily quota are untouched.
 */
function SpellingView({
  data,
  today,
  t,
  onExit,
}: {
  data: Overview;
  today: string;
  t: Strings;
  onExit: () => void;
}) {
  const queryClient = useQueryClient();
  // Setup phase first: choose source pool, how many words, shuffle,
  // and optionally hand-pick specific words (src/spellingSetup.ts).
  const [phase, setPhase] = useState<"setup" | "session">("setup");
  const [syncPools] = useState<Record<"studied" | "due" | "mistakes" | "new", Word[]>>(() => ({
    studied: spellingPoolFor(data),
    due: dueReviews(data),
    mistakes: [
      ...data.partitions.new,
      ...data.partitions.learning,
      ...data.partitions.review,
      ...data.partitions.mastered,
    ]
      .filter((w) => w.unknownCount + w.fuzzyCount > 0)
      .sort((a, b) => b.unknownCount + b.fuzzyCount - (a.unknownCount + a.fuzzyCount)),
    new: data.partitions.new,
  }));
  const [asyncPools, setAsyncPools] = useState<
    Partial<Record<"favourites" | "book", Word[]>>
  >({});
  const [poolKind, setPoolKind] = useState<SpellingPoolKind>(() =>
    syncPools.studied.length > 0 ? "studied" : "new",
  );
  const [count, setCount] = useState<SpellingCount>(SPELLING_ROUND_SIZE);
  const [shuffle, setShuffle] = useState(true);
  const [pickSpecific, setPickSpecific] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [pickQuery, setPickQuery] = useState("");
  // Session snapshot: source pool (synonym judging), tested words
  // (summary), and the eligible set + choices for 再练一轮.
  const [sourcePool, setSourcePool] = useState<Word[]>([]);
  const [sessionPool, setSessionPool] = useState<Word[]>([]);
  const lastRoundRef = useRef<{ eligible: Word[]; shuffle: boolean; count: SpellingCount } | null>(null);
  const [queue, setQueue] = useState<Word[]>([]);
  const [doneCount, setDoneCount] = useState(0);
  const [input, setInput] = useState("");
  // Non-null once the card has flipped to the 解析 back.
  const [revealedOutcome, setRevealedOutcome] = useState<"correct" | "skipped" | null>(null);
  const [hintShown, setHintShown] = useState(false);
  // Red input line after a wrong (or empty) submit; cleared on typing.
  const [inputWrong, setInputWrong] = useState(false);
  const [shaking, setShaking] = useState(false);
  // Message under the input line （不对，再试一次 / 先输入日语）; its slot
  // is fixed-height, so showing it never pushes anything down.
  const [message, setMessage] = useState<string | null>(null);
  // Flip mechanics shared with the flashcard deck (exact Figma flip
  // in theme.css); resetting to the next question's front is
  // instant, with no reverse-flip flash.
  const [flipInstant, setFlipInstant] = useState(true);
  // First-attempt results, by word id, for the score and the summary.
  const [firstResults, setFirstResults] = useState<Map<string, boolean>>(new Map());
  const retriedRef = useRef<Set<string>>(new Set());
  const inputRef = useRef<HTMLInputElement>(null);
  const flipTimer = useRef<number | null>(null);

  const current = queue[0];
  const currentId = current ? spellingWordKey(current) : undefined;
  // Per-word direction: favourites can span JLPT + HSK books.
  const direction = current?.direction ?? bookDirection(data.settings.currentBook);
  const finished = current == null;
  const sessionTotal = doneCount + queue.length;
  const correctCount = [...firstResults.values()].filter(Boolean).length;
  const wrongWords = sessionPool.filter((w) => firstResults.get(spellingWordKey(w)) === false);
  // Whether this appearance sends the word to the end of the round:
  // skipped, or missed on the first attempt, and not already retried.
  const willReappear =
    current != null &&
    !retriedRef.current.has(spellingWordKey(current)) &&
    (revealedOutcome === "skipped" || firstResults.get(spellingWordKey(current)) === false);

  // Favourites / whole-book pools load lazily (catalog chunks);
  // fetch both on entry so setup chips can show real counts.
  useEffect(() => {
    let cancelled = false;
    void api.listFavourites().then((words) => {
      if (!cancelled) setAsyncPools((prev) => ({ ...prev, favourites: words }));
    }).catch(() => {
      if (!cancelled) setAsyncPools((prev) => ({ ...prev, favourites: [] }));
    });
    void api.getBookWords().then((words) => {
      if (!cancelled) setAsyncPools((prev) => ({ ...prev, book: words }));
    }).catch(() => {
      if (!cancelled) setAsyncPools((prev) => ({ ...prev, book: [] }));
    });
    return () => { cancelled = true; };
  }, []);

  const poolWords: Word[] =
    poolKind === "favourites" || poolKind === "book"
      ? (asyncPools[poolKind] ?? [])
      : syncPools[poolKind];
  const poolLoading =
    (poolKind === "favourites" || poolKind === "book") && asyncPools[poolKind] == null;
  const selection = { count, shuffle, pickSpecific, selectedKeys };
  const eligible = eligibleSpellingWords(poolWords, selection);
  const sessionSize = spellingSessionSize(eligible.length, selection);

  const record = useMutation({
    mutationFn: async (seconds: number) => api.recordStudy({ today, seconds }),
    onError: () => {},
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["overview", today] }),
  });
  const recordRef = useRef(record.mutate);
  recordRef.current = record.mutate;

  // Study time counts toward 今日时长， flushed like a flashcard session.
  useEffect(() => {
    if (phase !== "session") return;
    const startedAt = Date.now();
    let flushed = 0;
    const tick = window.setInterval(() => {
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      if (secs - flushed >= 15) {
        recordRef.current(secs - flushed);
        flushed = secs;
      }
    }, 1000);
    return () => {
      window.clearInterval(tick);
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      if (secs - flushed > 0) recordRef.current(secs - flushed);
    };
  }, [phase]);

  // (Round recordings are preloaded in startSession/restart.)

  // Example-sentence audio loads as each question becomes current.
  useEffect(() => {
    if (current?.exampleAudioFile) preloadAudio([current.exampleAudioFile]);
  }, [current]);

  useEffect(
    () => () => {
    },
    [],
  );

  useEffect(
    () => () => {
      if (flipTimer.current) window.clearTimeout(flipTimer.current);
    },
    [],
  );

  // The first card starts on its front without animating in.
  useEffect(() => {
    const raf = window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => setFlipInstant(false)),
    );
    return () => window.cancelAnimationFrame(raf);
  }, []);

  // Focus the input line for each new question. Once flipped, the
  // input is blurred (see reveal) so the keyboard drops away and the
  // 解析 back is fully visible.
  useEffect(() => {
    if (!revealedOutcome && currentId != null) inputRef.current?.focus();
  }, [currentId, revealedOutcome]);

  const judge = (word: Word, typed: string): boolean => {
    if (word.direction === "zh") {
      // Type the Chinese: hanzi, or pinyin (tone marks optional).
      const hanzi = typed.trim().replace(/\s/g, "");
      const pinyin = normalizePinyin(typed);
      if (!hanzi && !pinyin) return false;
      return sourcePool
        .filter((w) => w.direction === word.direction && w.meaning === word.meaning)
        .some(
          (w) =>
            hanzi === w.headword ||
            (pinyin.length > 0 && pinyin === normalizePinyin(w.romanization)),
        );
    }
    const answer = normalizeJapanese(typed);
    if (!answer) return false;
    // Another studied word with the identical Chinese meaning is an
    // equally correct translation, so accept it too.
    return sourcePool
      .filter((w) => w.direction === word.direction && w.meaning === word.meaning)
      .some(
        (w) =>
          answer === normalizeJapanese(w.headword) ||
          answer === normalizeJapanese(w.reading),
      );
  };

  const recordFirst = (word: Word, correct: boolean) => {
    const key = spellingWordKey(word);
    if (!firstResults.has(key)) {
      setFirstResults((m) => new Map(m).set(key, correct));
    }
  };

  const triggerShake = () => {
    // Drop the class for a frame so a repeat wrong answer shakes again.
    setShaking(false);
    window.requestAnimationFrame(() => setShaking(true));
  };

  // Flip to the 解析 back and play the word's recording once the card
  // settles (600ms, matching .card-flip), as in the flashcard deck.
  const reveal = (outcome: "correct" | "skipped") => {
    if (!current) return;
    const word = current;
    setRevealedOutcome(outcome);
    setMessage(null);
    setInputWrong(false);
    setShaking(false);
    if (outcome === "correct") playCorrectSound();
    vibrateForGrade(outcome === "correct" ? "known" : "unknown");
    inputRef.current?.blur();
    if (flipTimer.current) window.clearTimeout(flipTimer.current);
    flipTimer.current = window.setTimeout(() => playWordAudio(word), 600);
  };

  // Live checking: as soon as what is typed matches the answer, the
  // card flips to the 解析 back with the correct-answer chime — no
  // submit press needed. Exact match only, so it can never fire
  // early on a half-typed word.
  const handleInputChange = (value: string) => {
    setInput(value);
    if (inputWrong) setInputWrong(false);
    if (message) setMessage(null);
    if (current && !revealedOutcome && judge(current, value)) {
      recordFirst(current, true);
      reveal("correct");
    }
  };

  // Enter still checks a wrong (or empty) answer for shake feedback,
  // and moves to the next question once the card has flipped.
  const submit = () => {
    if (!current) return;
    if (revealedOutcome) {
      next();
      return;
    }
    if (!input.trim()) {
      setInputWrong(true);
      setMessage(t.enterFirst(direction));
      triggerShake();
      inputRef.current?.focus();
      return;
    }
    if (judge(current, input)) {
      recordFirst(current, true);
      reveal("correct");
    } else {
      // Wrong: shake + red (text and line), stay on the front, try
      // again. No select-all: the selection highlight would hide the
      // red text the user asked for.
      recordFirst(current, false);
      setInputWrong(true);
      setMessage(t.wrongRetry);
      vibrateForGrade("unknown");
      triggerShake();
      inputRef.current?.focus();
    }
  };

  const skip = () => {
    if (!current || revealedOutcome) return;
    recordFirst(current, false);
    reveal("skipped");
  };

  const next = () => {
    if (!current || !revealedOutcome) return;
    const missed = willReappear;
    if (missed) retriedRef.current.add(spellingWordKey(current));
    if (flipTimer.current) window.clearTimeout(flipTimer.current);
    // Instant reset to the next question's front — no reverse flip.
    setFlipInstant(true);
    setQueue((q) => {
      const [, ...rest] = q;
      return missed ? [...rest, current] : rest;
    });
    setDoneCount((c) => c + 1);
    setInput("");
    setRevealedOutcome(null);
    setHintShown(false);
    setInputWrong(false);
    setShaking(false);
    setMessage(null);
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => setFlipInstant(false)),
    );
  };

  const resetRoundState = () => {
    retriedRef.current = new Set();
    setFirstResults(new Map());
    setDoneCount(0);
    setInput("");
    setRevealedOutcome(null);
    setHintShown(false);
    setInputWrong(false);
    setShaking(false);
    setMessage(null);
    setFlipInstant(true);
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => setFlipInstant(false)),
    );
  };

  const startSession = () => {
    if (sessionSize === 0 || poolLoading) return;
    const round = resolveSpellingQueue(poolWords, selection);
    lastRoundRef.current = { eligible, shuffle, count };
    setSourcePool(poolWords);
    setSessionPool(round);
    resetRoundState();
    setQueue(round);
    preloadWordAudio(round);
    setPhase("session");
  };

  const restart = () => {
    const last = lastRoundRef.current;
    if (!last) {
      setPhase("setup");
      return;
    }
    const round = resolveSpellingQueue(last.eligible, {
      count: last.count,
      shuffle: last.shuffle,
      pickSpecific: false,
      selectedKeys: new Set(),
    });
    resetRoundState();
    setSessionPool(round);
    setQueue(round);
    preloadWordAudio(round);
  };

  const backToSetup = () => {
    resetRoundState();
    setQueue([]);
    setPhase("setup");
  };

  if (phase === "setup") {
    const poolLabel = (kind: SpellingPoolKind): string =>
      kind === "studied"
        ? t.spellingPoolStudied
        : kind === "due"
          ? t.spellingPoolDue
          : kind === "mistakes"
            ? t.spellingPoolMistakes
            : kind === "favourites"
              ? t.spellingPoolFavourites
              : kind === "new"
                ? t.spellingPoolNew
                : t.spellingPoolBook;
    const poolCount = (kind: SpellingPoolKind): number | null =>
      kind === "favourites" || kind === "book"
        ? (asyncPools[kind]?.length ?? null)
        : syncPools[kind].length;
    const filtered = filterSpellingWords(poolWords, pickQuery);
    const shown = filtered.slice(0, 100);
    const toggleKey = (key: string) =>
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    const switchBtn = (
      label: string,
      checked: boolean,
      onToggle: () => void,
    ) => (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={onToggle}
        className={`switch-track tap-44 relative h-8 w-[52px] shrink-0 rounded-full transition-colors ${
          checked ? "bg-[#779be7]" : "bg-[var(--surface-2)]"
        }`}
      >
        <span
          aria-hidden="true"
          className={`absolute top-1 h-6 w-6 rounded-full bg-white shadow transition-all duration-300 ${
            checked ? "left-[24px]" : "left-1"
          }`}
          style={{ transitionTimingFunction: "cubic-bezier(0.34, 1.56, 0.64, 1)" }}
        />
      </button>
    );
    return (
      <div className="min-h-dvh bg-[var(--study-bg)] text-[var(--text)]">
        <main className="mx-auto w-full max-w-3xl px-5 pb-36 pt-safe md:px-8">
          <header className="flex items-center gap-3 pt-4">
            <button
              type="button"
              onClick={onExit}
              aria-label={t.endSpelling}
              className="speaker-btn flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--text-2)]"
            >
              <X size={26} strokeWidth={2.2} />
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-2xl font-bold tracking-tight md:text-3xl">
                {t.spellingSetupTitle}
              </h1>
              <p className="mt-0.5 text-sm text-[var(--dim)]">{t.spellingSetupSub}</p>
            </div>
          </header>

          <section
            aria-label={t.spellingPoolLabel}
            className="spring-in mt-6 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--panel-shadow)]"
          >
            <h2 className="text-base font-semibold">{t.spellingPoolLabel}</h2>
            <div className="mt-3.5 flex flex-wrap gap-2.5">
              {SPELLING_POOL_KINDS.map((kind) => {
                const n = poolCount(kind);
                const selected = poolKind === kind;
                return (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setPoolKind(kind);
                      setSelectedKeys(new Set());
                      setPickQuery("");
                    }}
                    className={`chip-btn rounded-full px-4 py-3 text-sm font-semibold tabular-nums ${
                      selected
                        ? "bg-[#779be7] text-white"
                        : "bg-[var(--surface-2)] text-[var(--dim)]"
                    }`}
                  >
                    {poolLabel(kind)}
                    <span className={selected ? "text-white/80" : "text-[var(--faint)]"}>
                      {" · "}
                      {n == null ? "…" : t.spellingPoolCount(n)}
                    </span>
                  </button>
                );
              })}
            </div>
            {poolLoading && (
              <div role="status" aria-label={t.spellingLoadingPool} aria-busy="true" className="mt-4 flex gap-2">
                <span className="sr-only">{t.spellingLoadingPool}</span>
                {Array.from({ length: 3 }, (_, i) => (
                  <span key={i} aria-hidden="true" className="skeleton h-11 w-24 rounded-full" />
                ))}
              </div>
            )}
            {!poolLoading && poolWords.length === 0 && (
              <p role="status" className="mt-3 text-sm font-medium text-[var(--orange-badge-text)]">
                {t.spellingPoolEmpty}
              </p>
            )}
          </section>

          <section
            aria-label={t.spellingCountLabel}
            className="spring-in mt-4 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--panel-shadow)]"
            style={{ animationDelay: "70ms" }}
          >
            <h2 className="text-base font-semibold">{t.spellingCountLabel}</h2>
            <div className="mt-3.5 flex flex-wrap gap-2.5">
              {SPELLING_COUNT_OPTIONS.map((option) => {
                const selected = count === option;
                return (
                  <button
                    key={String(option)}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setCount(option)}
                    className={`chip-btn min-w-14 rounded-full px-4 py-3 text-sm font-semibold tabular-nums ${
                      selected
                        ? "bg-[#779be7] text-white"
                        : "bg-[var(--surface-2)] text-[var(--dim)]"
                    }`}
                  >
                    {option === "all" ? t.spellingCountAll : option}
                  </button>
                );
              })}
            </div>
            <div className="mt-5 flex items-center gap-3 border-t border-[var(--border)] pt-4">
              <Shuffle size={19} aria-hidden="true" className="shrink-0 text-[var(--accent-deep)]" />
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-semibold">{t.spellingShuffle}</span>
                <span className="block text-sm text-[var(--dim)]">{t.spellingShuffleDesc}</span>
              </span>
              {switchBtn(t.spellingShuffle, shuffle, () => setShuffle(!shuffle))}
            </div>
            <div className="mt-4 flex items-center gap-3 border-t border-[var(--border)] pt-4">
              <ListChecks size={19} aria-hidden="true" className="shrink-0 text-[var(--accent-deep)]" />
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-semibold">{t.spellingPickSpecific}</span>
                <span className="block text-sm text-[var(--dim)]">{t.spellingPickDesc}</span>
              </span>
              {switchBtn(t.spellingPickSpecific, pickSpecific, () =>
                setPickSpecific(!pickSpecific),
              )}
            </div>

            {pickSpecific && (
              <div className="mt-4 border-t border-[var(--border)] pt-4">
                <div className="flex flex-wrap items-center gap-2.5">
                  <label className="relative min-w-44 flex-1">
                    <Search
                      size={17}
                      aria-hidden="true"
                      className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--faint)]"
                    />
                    <input
                      type="search"
                      value={pickQuery}
                      onChange={(e) => setPickQuery(e.target.value)}
                      placeholder={t.spellingPickSearch}
                      aria-label={t.spellingPickSearch}
                      className="w-full rounded-full bg-[var(--surface-2)] py-2.5 pl-10 pr-4 text-sm text-[var(--text)] outline-none placeholder:text-[var(--faint)] focus:ring-2 focus:ring-[#779be7]"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedKeys((prev) => {
                        const next = new Set(prev);
                        for (const w of shown) next.add(spellingWordKey(w));
                        return next;
                      })
                    }
                    className="chip-btn rounded-full bg-[var(--surface-2)] px-4 py-3 text-sm font-semibold text-[var(--text-2)]"
                  >
                    {t.spellingSelectShown}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedKeys(new Set())}
                    className="chip-btn rounded-full bg-[var(--surface-2)] px-4 py-3 text-sm font-semibold text-[var(--text-2)]"
                  >
                    {t.spellingClearSelection}
                  </button>
                  <span role="status" className="text-sm font-semibold tabular-nums text-[var(--accent-deep)]">
                    {t.spellingSelectedCount(selectedKeys.size)}
                  </span>
                </div>
                {filtered.length > shown.length && (
                  <p className="mt-2.5 text-xs text-[var(--dim)]">
                    {t.spellingShownCap(shown.length, filtered.length)}
                  </p>
                )}
                <ul className="mt-3 max-h-80 divide-y divide-[var(--border)] overflow-y-auto pr-1">
                  {shown.map((word) => {
                    const key = spellingWordKey(word);
                    const checked = selectedKeys.has(key);
                    return (
                      <li key={key}>
                        <label
                          className={`pick-row flex cursor-pointer items-center gap-3 rounded-2xl px-3 py-2.5 ${
                            checked ? "bg-[var(--accent-tint)]" : ""
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleKey(key)}
                            aria-label={word.headword}
                            className="h-5 w-5 shrink-0 accent-[#779be7]"
                          />
                          <span
                            className={`${wordFont(word.direction)} w-28 shrink-0 truncate text-lg font-semibold`}
                            lang={word.direction === "ja" ? "ja" : "zh-CN"}
                          >
                            {word.headword}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm text-[var(--dim)]">
                              {word.reading} · {word.romanization}
                            </span>
                            <span className="block truncate text-sm">{word.meaning}</span>
                          </span>
                          <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-2.5 py-0.5 text-xs font-semibold text-[var(--dim)]">
                            {word.book}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                  {shown.length === 0 && (
                    <li className="py-6 text-center text-sm text-[var(--dim)]">{t.noMatch}</li>
                  )}
                </ul>
              </div>
            )}
          </section>
        </main>

        <div className="fixed inset-x-0 bottom-0 bg-gradient-to-t from-[var(--study-bg)] via-[var(--study-bg)] to-transparent px-5 pb-safe pt-8">
          <div className="mx-auto w-full max-w-3xl pb-4">
            {pickSpecific && selectedKeys.size === 0 && poolWords.length > 0 && (
              <p role="status" className="mb-2.5 text-center text-sm font-medium text-[var(--orange-badge-text)]">
                {t.spellingPickEmpty}
              </p>
            )}
            <button
              type="button"
              disabled={sessionSize === 0 || poolLoading}
              onClick={startSession}
              className="btn-3d flex h-14 w-full items-center justify-center gap-2 rounded-full bg-[#779be7] text-lg font-bold text-white disabled:opacity-45"
            >
              {poolLoading ? t.spellingLoadingPool : t.spellingStart(sessionSize)}
              <ArrowRight size={19} aria-hidden="true" className="start-arrow" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  const chipLabel = current
    ? `${t.spelling}${current.freq ? ` · ${current.book} ${current.freq}` : direction === "zh" ? ` · ${bookExam(current.book)} ${bookLevel(current.book)}` : ""}`
    : t.spelling;

  return (
    <div className="relative min-h-dvh bg-[var(--study-bg)] text-[var(--text)]">
      <OneScreen>
        <header className="px-5 pb-1 pt-safe min-[900px]:mx-auto min-[900px]:w-full min-[900px]:max-w-[760px]">
          <div className="relative flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={onExit}
              aria-label={t.endSpelling}
              className="speaker-btn flex h-11 w-11 items-center justify-center rounded-full text-[var(--text-2)]"
            >
              <X size={26} strokeWidth={2.2} />
            </button>
            <p
              className="text-xl font-semibold tabular-nums tracking-wide text-[var(--text)]"
              aria-label={t.spellingProgressAria(doneCount, sessionTotal, correctCount)}
            >
              {doneCount} / {sessionTotal}
            </p>
            <span className="flex h-11 w-11 items-center justify-center" aria-hidden="true" />
          </div>
          <div className="mt-3 h-2.5 overflow-hidden rounded-full bg-[var(--surface-2)]">
            <div
              className="progress-fill h-full rounded-full bg-[#779be7]"
              style={{
                width: `${sessionTotal ? Math.min(100, (doneCount / sessionTotal) * 100) : 0}%`,
              }}
            />
          </div>
        </header>

        <OneScreen.Fill scroll={finished}>
          {finished ? (
            <div className="flex min-h-full flex-col items-center justify-center px-8 py-8 text-center">
              {sessionPool.length === 0 ? (
                <>
                  <p className="text-2xl font-bold text-[var(--text)]">{t.spelling}</p>
                  <p className="mt-4 text-lg leading-relaxed text-[var(--dim)]">{t.spellingNone}</p>
                  <button
                    type="button"
                    onClick={onExit}
                    className="btn-3d mt-8 h-14 w-full max-w-md rounded-full bg-[#779be7] text-lg font-bold text-white"
                  >
                    {t.backHome}
                  </button>
                </>
              ) : (
                <>
              <p className="text-2xl font-bold text-[var(--text)]">{t.roundDone}</p>
              <p className="mt-4 text-lg tabular-nums text-[var(--dim)]">
                {t.correctCount}{" "}
                <span className="font-bold text-[var(--tile-mint-text)]">{correctCount}</span>
                {" / "}
                {t.wordsUnit(firstResults.size)}
                {firstResults.size > 0 &&
                  `（${Math.round((correctCount / firstResults.size) * 100)}%）`}
              </p>
              <p className="mt-3 max-w-sm text-[15px] leading-relaxed text-[var(--ink-2)]">
                {t.spellingAffirm(correctCount, firstResults.size)}
              </p>
              {wrongWords.length > 0 && (
                <div className="mt-7 w-full max-w-md text-left">
                  <p className="text-sm font-medium text-[var(--dim)]">{t.wrongList}</p>
                  <ul className="mt-2 divide-y divide-[var(--border)]">
                    {wrongWords.map((w) => (
                      <li key={spellingWordKey(w)} className="flex items-center gap-3 py-2.5">
                        <span className={`${wordFont(direction)} w-24 shrink-0 text-xl leading-snug`} lang={direction === "ja" ? "ja" : "zh-CN"}>
                          {w.headword}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm text-[var(--dim)]">
                            {w.reading} · {w.romanization}
                          </span>
                          <span className="line-clamp-2 text-[15px] leading-snug">
                            {w.meaning}
                          </span>
                        </span>
                        <button
                          type="button"
                          aria-label={t.speakAria(w.reading)}
                          onClick={() => playWordAudio(w)}
                          className="speaker-btn flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-tint)] text-[var(--accent-deep)]"
                        >
                          <Volume2 size={18} />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <button
                type="button"
                onClick={restart}
                className="btn-3d mt-8 h-14 w-full max-w-md rounded-full bg-[#779be7] text-lg font-bold text-white"
              >
                {t.againRound}
              </button>
              <button
                type="button"
                onClick={backToSetup}
                className="btn-3d-soft mt-3 h-14 w-full max-w-md rounded-full bg-[var(--surface)] text-lg font-bold text-[var(--text)]"
              >
                {t.spellingReselect}
              </button>
              <button
                type="button"
                onClick={onExit}
                className="mt-3 h-12 w-full max-w-md rounded-full text-base font-semibold text-[var(--dim)]"
              >
                {t.backHome}
              </button>
                </>
              )}
            </div>
          ) : (
            <form
              className="flex h-full min-h-0 flex-col items-center justify-center px-5 py-3"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              {/* The flipping card. touch-action/cursor override the
                  deck's drag styling: this card is typed on, not
                  dragged. No scrollbar inside the card: both faces
                  are sized/clamped to fit on one page. Explicit
                  height/width caps like the deck card (not flex-1
                  alone), centred in the remaining space, so the
                  card can never collapse to nothing. */}
              <div className="flex min-h-0 w-full shrink justify-center">
              <div
                className={`study-card study-card-sized relative w-full max-w-[620px] ${revealedOutcome ? "flipped" : ""}`}
                style={{ touchAction: "auto", cursor: "default" }}
                aria-label={
                  revealedOutcome
                    ? `${current.headword}，${current.meaning}`
                    : t.questionAria(current.meaning)
                }
              >
                <div className={`card-flip ${flipInstant ? "card-flip-instant" : ""}`}>
                  {/* Front: Chinese meaning + the underline input,
                      right on the card. */}
                  <section
                    aria-hidden={revealedOutcome != null}
                    className={`card-face card-face-front absolute inset-0 overflow-hidden rounded-[32px] border border-[var(--border)] bg-[var(--card-front)] ${revealedOutcome ? "pointer-events-none" : ""}`}
                  >
                    <div className="flex h-full flex-col overflow-hidden px-5 pb-5 pt-5">
                      <div className="flex h-10 items-start justify-center">
                        <span className="mt-1 truncate rounded-full bg-[var(--chip)] px-3.5 py-1 text-sm font-medium text-[var(--text-2)]">
                          {chipLabel}
                        </span>
                      </div>
                      <div className="flex min-h-0 flex-1 flex-col items-center justify-center py-2 text-center">
                        <p className="text-sm text-[var(--dim)]">{t.spellingPrompt(direction)}</p>
                        <p className={`${meaningFont(direction)} mt-2 line-clamp-3 max-w-md text-2xl font-semibold leading-snug text-[var(--text)]`} lang={direction === "ja" ? "zh-CN" : "ja"}>
                          {current.meaning}
                        </p>
                        <p className="mt-3 h-5 text-sm leading-5 tracking-wide text-[var(--dim)]">
                          {current.pos}
                        </p>
                        {/* Fixed-height hint slot: showing the hint
                            never pushes the input line down. */}
                        <p
                          role="status"
                          className={`${wordFont(direction)} mt-4 h-7 text-lg leading-7 text-[var(--tile-amber-text)]`}
                        >
                          {hintShown && !revealedOutcome
                            ? direction === "zh"
                              ? t.spellingHint(direction, current.headword.charAt(0), current.headword.length)
                              : t.spellingHint(direction, current.reading.charAt(0), current.reading.length)
                            : ""}
                        </p>
                        <div
                          className={`mt-1 w-full max-w-[320px] ${shaking ? "spelling-shake" : ""}`}
                          onAnimationEnd={() => setShaking(false)}
                        >
                          <label htmlFor="spelling-input" className="sr-only">
                            {t.inputLabel(direction)}
                          </label>
                          <input
                            id="spelling-input"
                            ref={inputRef}
                            type="text"
                            lang={direction === "zh" ? "zh-CN" : "ja"}
                            value={input}
                            disabled={revealedOutcome != null}
                            tabIndex={revealedOutcome ? -1 : 0}
                            onFocus={primeSound}
                            onChange={(e) => handleInputChange(e.target.value)}
                            placeholder={t.inputPlaceholder(direction)}
                            autoComplete="off"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            enterKeyHint={revealedOutcome ? "next" : "done"}
                            aria-invalid={inputWrong}
                            className={`${wordFont(direction)} w-full rounded-none border-0 border-b-2 bg-transparent px-2 py-2 text-center text-[28px] leading-tight outline-none transition-colors placeholder:text-base placeholder:text-[var(--faint)] ${
                              inputWrong
                                ? "border-[#e5484d] text-[#e5484d]"
                                : "border-[var(--border)] text-[var(--text)] focus:border-[#779be7]"
                            }`}
                          />
                        </div>
                        {/* 提示 / 跳过 directly below the typing line,
                            on the card itself: visible and tappable
                            while typing, no need to dismiss the
                            keyboard first. */}
                        <div className="mt-4 flex items-center justify-center gap-3">
                          <button
                            type="button"
                            disabled={hintShown}
                            tabIndex={revealedOutcome ? -1 : 0}
                            aria-label={t.hintAria(direction)}
                            onClick={() => {
                              setHintShown(true);
                              inputRef.current?.focus();
                            }}
                            className="flex h-11 shrink-0 items-center gap-1 rounded-full bg-[var(--surface-2)] px-4 text-sm font-medium text-[var(--dim)] disabled:opacity-40"
                          >
                            <Lightbulb size={16} aria-hidden="true" />
                            {t.hint}
                          </button>
                          <button
                            type="button"
                            tabIndex={revealedOutcome ? -1 : 0}
                            aria-label={t.skipAria}
                            onClick={skip}
                            className="flex h-11 shrink-0 items-center gap-1 rounded-full bg-[var(--surface-2)] px-4 text-sm font-medium text-[var(--dim)]"
                          >
                            <SkipForward size={16} aria-hidden="true" />
                            {t.skip}
                          </button>
                        </div>
                        {/* Fixed-height message slot, same reason. */}
                        <p
                          role="status"
                          className="mt-2.5 h-6 text-[15px] font-medium leading-6 text-[#e5484d]"
                        >
                          {message ?? ""}
                        </p>
                      </div>
                    </div>
                  </section>
                  {/* Back: the 解析 page, laid out like the flashcard
                      back — kanji, pronunciation on its own line,
                      音调/词性 below it, meaning, then the example. */}
                  <section
                    aria-hidden={revealedOutcome == null}
                    className={`card-face card-face-back absolute inset-0 overflow-hidden rounded-[32px] bg-[var(--card-back)] text-white spelling-back ${revealedOutcome ? "" : "pointer-events-none"}`}
                  >
                    <div className="absolute inset-x-0 top-0 flex items-start justify-between px-5 pt-5">
                      <span className="flex h-11 w-11" aria-hidden="true" />
                      <span className="mt-1 rounded-full bg-[var(--chip)] px-3.5 py-1 text-sm font-medium text-[var(--text-2)]">
                        {chipLabel}
                      </span>
                      <button
                        type="button"
                        aria-label={t.speakAria(current.reading)}
                        tabIndex={revealedOutcome ? 0 : -1}
                        onClick={() => playWordAudio(current)}
                        className="speaker-btn flex h-11 w-11 items-center justify-center rounded-full text-[var(--text-2)]"
                      >
                        <Volume2 size={24} aria-hidden="true" />
                      </button>
                    </div>
                    <div className="flex h-full flex-col overflow-hidden px-6 pb-5 pt-12 sm:px-7">
                      <div className="mx-auto flex min-h-0 w-full max-w-md flex-1 flex-col items-center justify-center py-1 text-center">
                        <p
                          role="status"
                          className={`flex items-center gap-1.5 rounded-full px-3.5 py-1 text-[15px] font-bold ${revealedOutcome === "correct" ? "correct-celebrate" : ""} ${
                            revealedOutcome === "correct"
                              ? "bg-[var(--tile-mint)] text-[var(--tile-mint-text)]"
                              : "bg-[var(--tile-amber)] text-[var(--tile-amber-text)]"
                          }`}
                        >
                          {revealedOutcome === "correct" ? (
                            <>
                              <Check size={18} strokeWidth={3} aria-hidden="true" /> {t.correct}
                            </>
                          ) : (
                            t.correctAnswer
                          )}
                        </p>
                        <p
                          className={`${wordFont(direction)} mt-3 max-w-full truncate whitespace-nowrap leading-tight text-[var(--text)]`} lang={direction === "ja" ? "ja" : "zh-CN"}
                          style={{
                            fontSize:
                              current.headword.length > 6
                                ? 26
                                : current.headword.length > 5
                                  ? 30
                                  : current.headword.length > 4
                                    ? 34
                                    : current.headword.length > 3
                                      ? 38
                                      : 44,
                          }}
                        >
                          {current.headword}
                        </p>
                        <p className={`${wordFont(direction)} mt-2 line-clamp-1 text-base font-medium leading-snug tracking-wide text-[var(--text-2)]`} lang={direction === "ja" ? "ja" : "zh-CN"}>
                          {current.reading}
                          {direction === "ja" && (
                            <span className="ml-2.5 text-[15px] font-normal text-[var(--dim)]">
                              {current.romanization}
                            </span>
                          )}
                        </p>
                        {(current.accent || current.pos) && (
                          <p className="mt-1.5 text-sm leading-snug tracking-wide text-[var(--dim)]">
                            {current.accent && <span>{t.accent} {current.accent}</span>}
                            {current.accent && current.pos && <span> · </span>}
                            {current.pos && <span>{current.pos}</span>}
                          </p>
                        )}
                        <p className={`${meaningFont(direction)} mt-2.5 line-clamp-2 text-lg font-medium leading-relaxed text-[var(--text)]`} lang={direction === "ja" ? "zh-CN" : "ja"}>
                          {current.meaning}
                        </p>
                        {revealedOutcome === "skipped" && input.trim() && (
                          <p className="mt-2 text-sm text-[var(--dim)]">
                            {t.youWrote}<span className={wordFont(direction)}>{input.trim()}</span>
                          </p>
                        )}
                        {current.example && (
                        <div className="mt-4 w-full border-t border-white/25 pt-3">
                          <div className="flex items-center justify-center gap-1">
                            <span className="text-xs font-medium tracking-[0.2em] text-[var(--faint)]">
                              {t.example}
                            </span>
                            <button
                              type="button"
                              tabIndex={revealedOutcome ? 0 : -1}
                              aria-label={t.speakExample}
                              onClick={() => playExampleAudio(current)}
                              className="speaker-btn tap-44 flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-2)]"
                            >
                              <Volume2 size={18} aria-hidden="true" />
                            </button>
                          </div>
                          <p className={`${wordFont(direction)} mt-1.5 line-clamp-3 text-center text-[15px] leading-relaxed text-[var(--text-2)]`} lang={direction === "ja" ? "ja" : "zh-CN"}>
                            {current.example}
                          </p>
                          <p className={`${meaningFont(direction)} mt-1 line-clamp-2 text-center text-sm leading-relaxed text-[var(--dim)]`} lang={direction === "ja" ? "zh-CN" : "ja"}>
                            {current.exampleMeaning}
                          </p>
                        </div>
                        )}
                      </div>
                      {/* Fixed-height slot on the card back, so the
                          note never shifts the 解析 layout. */}
                      <p
                        role="status"
                        className="h-6 pt-2 text-center text-sm font-medium leading-6 text-[var(--dim)]"
                      >
                        {willReappear ? t.reappearNote : ""}
                      </p>
                    </div>
                  </section>
                </div>
              </div>
              </div>

              {/* Footer keeps the same height in every state, so
                  flipping never moves the card. 提示 / 跳过 live on
                  the card front below the typing line, not down here. */}
              <div className="w-full max-w-[620px] shrink-0 pt-3">
                {revealedOutcome ? (
                  <button
                    type="submit"
                    aria-label={t.next}
                    className="btn-3d h-14 w-full rounded-full bg-[#779be7] text-lg font-bold text-white"
                  >
                    {t.next}
                  </button>
                ) : (
                  // No submit button: a correct answer flips the card
                  // by itself. This slot keeps the footer height (and
                  // says so); Enter checks a wrong answer.
                  <p
                    role="status"
                    className="flex h-14 w-full items-center justify-center rounded-full bg-[var(--surface-2)] text-[15px] font-medium text-[var(--dim)]"
                  >
                    {t.autoFlip}
                  </p>
                )}
              </div>
            </form>
          )}
        </OneScreen.Fill>
        <div className="pb-safe" />
      </OneScreen>
    </div>
  );
}

/* ---------------------------------- Deck ---------------------------------- */

function gradeSegments(t: Strings): {
  grade: Grade;
  label: string;
  hint: string;
  aria: string;
  pillClass: string;
}[] {
  return [
    {
      grade: "unknown",
      label: t.gradeUnknown,
      hint: t.gradeUnknownHint,
      aria: t.gradeUnknownAria,
      pillClass: "grade-btn-unknown border-[#e2c7bd] bg-[var(--surface)] text-[#955048]",
    },
    {
      grade: "fuzzy",
      label: t.gradeFuzzy,
      hint: t.gradeFuzzyHint,
      aria: t.gradeFuzzyAria,
      pillClass: "grade-btn-fuzzy border-[#ddd7bb] bg-[var(--surface)] text-[#8c7b35]",
    },
    {
      grade: "known",
      label: t.gradeKnown,
      hint: t.gradeKnownHint,
      aria: t.gradeKnownAria,
      pillClass: "grade-btn-known border-[#b9c9ed] bg-[var(--surface)] text-[#6689d4]",
    },
    {
      grade: "mastered",
      label: t.gradeMastered,
      hint: t.gradeMasteredHint,
      aria: t.gradeMasteredAria,
      pillClass: "grade-btn-mastered border-[#779be7] bg-[#779be7] text-white",
    },
  ];
}

/*
 * Completion medal: a gold medallion with a star and blue ribbons,
 * drawn as SVG (no emoji), following the user's reference photo.
 */
/*
 * Lightweight CSS confetti for the completion page: palette-coloured
 * pieces fall once from the top (deterministic pseudo-random layout,
 * no library). Decorative only — hidden from AT and disabled under
 * prefers-reduced-motion in theme.css.
 */
const CONFETTI_COLOURS = ["#779be7", "#6689d4", "#e8945a", "#f5c518", "#a9c2f5", "#f2a7bb"];
function Confetti() {
  const pieces = Array.from({ length: 72 }, (_, i) => {
    const rand = (seed: number) => {
      const x = Math.sin(i * 127.1 + seed * 311.7) * 43758.5453;
      return x - Math.floor(x);
    };
    return {
      left: rand(1) * 100,
      delay: rand(2) * 0.9,
      duration: 2.4 + rand(3) * 1.6,
      size: 6 + rand(4) * 7,
      colour: CONFETTI_COLOURS[i % CONFETTI_COLOURS.length],
      round: rand(5) > 0.6,
      drift: (rand(6) - 0.5) * 160,
      spin: 360 + rand(7) * 540,
    };
  });
  return (
    <div aria-hidden="true" className="confetti pointer-events-none absolute inset-0 overflow-hidden">
      {pieces.map((piece, i) => (
        <span
          key={i}
          className="confetti-piece"
          style={
            {
              left: `${piece.left}%`,
              width: piece.size,
              height: piece.round ? piece.size : piece.size * 0.45,
              backgroundColor: piece.colour,
              borderRadius: piece.round ? "50%" : "2px",
              animationDelay: `${piece.delay}s`,
              animationDuration: `${piece.duration}s`,
              "--confetti-drift": `${piece.drift}px`,
              "--confetti-spin": `${piece.spin}deg`,
            } as React.CSSProperties
          }
        />
      ))}
    </div>
  );
}

function CompletionMedal() {
  return (
    <svg
      width="104"
      height="118"
      viewBox="0 0 104 118"
      aria-hidden="true"
      className="shrink-0"
    >
      {/* Ribbons behind the medallion. */}
      <path d="M36 62 L22 104 L38 94 L48 108 L54 70 Z" fill="#779be7" />
      <path d="M68 62 L82 104 L66 94 L56 108 L50 70 Z" fill="#6689d4" />
      {/* Gold medallion with a lighter inner ring. */}
      <circle cx="52" cy="44" r="40" fill="#f5a623" />
      <circle cx="52" cy="44" r="33" fill="#ffc93c" />
      <circle cx="52" cy="44" r="33" fill="none" stroke="#ffe9a8" strokeWidth="3" />
      {/* Star. */}
      <path
        d="M52 26 L57.3 38.6 L70.8 39.7 L60.6 48.5 L63.7 61.7 L52 54.6 L40.3 61.7 L43.4 48.5 L33.2 39.7 L46.7 38.6 Z"
        fill="#fff7dd"
      />
    </svg>
  );
}

function DeckView({
  partition,
  autoStart,
  data,
  today,
  t,
  lang,
  onExit,
  onContinue,
  canContinue,
  theme,
  onThemeChange,
  onLanguageChange,
}: {
  partition: PartitionKey;
  // 开始背词 / 复习 on the front page go straight into the cards; the
  // smaller partition buttons still open on the 今日学习计划 sheet.
  autoStart: boolean;
  data: Overview;
  today: string;
  t: Strings;
  lang: UiLanguage;
  onExit: () => void;
  onContinue: () => Promise<boolean>;
  canContinue: boolean;
  theme: Appearance;
  onThemeChange: (t: Appearance | null) => void;
  onLanguageChange: (l: UiLanguage | null) => void;
}) {
  const queryClient = useQueryClient();
  const direction = bookDirection(data.settings.currentBook);
  // Start flow （开始学习） offers 今日学习计划 vs 无限模式 in the sheet;
  // the 复习 tab's deck is review-only by design (partition fixed).
  const startFlow = partition === "mixed" || partition === "unlimited";
  const [mode, setMode] = useState<"today" | "unlimited">(
    partition === "unlimited" ? "unlimited" : "today",
  );
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const metaTitle = startFlow
    ? mode === "unlimited"
      ? t.modeUnlimited
      : t.modeToday
    : partitionTitle(t, partition);
  // Start-of-study sheet first; tapping 开始 enters the deck.
  const [started, setStarted] = useState(autoStart);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Unlimited mode needs the whole book (queued words are not in the
  // overview snapshot); loaded on first selecting the mode.
  const [bookWords, setBookWords] = useState<Word[] | null>(null);
  const [bookLoadFailed, setBookLoadFailed] = useState(false);
  useEffect(() => {
    if (mode !== "unlimited" || bookWords) return;
    let cancelled = false;
    api
      .getBookWords()
      .then((words) => {
        if (!cancelled) setBookWords(words);
      })
      .catch(() => {
        if (!cancelled) setBookLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, bookWords]);
  // Replacement words drawn mid-session (skipped already-known words) are
  // not in the overview snapshot yet; keep them alongside it.
  const [extraWords, setExtraWords] = useState<Map<number, Word>>(new Map());
  const allWords = useMemo(() => {
    const map = new Map<number, Word>();
    for (const list of Object.values(data.partitions)) for (const w of list) map.set(w.id, w);
    for (const w of bookWords ?? []) if (!map.has(w.id)) map.set(w.id, w);
    for (const w of extraWords.values()) map.set(w.id, w);
    return map;
  }, [data, bookWords, extraWords]);

  // Session composition: due reviews interleaved with new words
  // (review, new, review, new…) in both modes — unlimited simply
  // draws its new words from the whole remaining book instead of
  // today's unlocked set, and runs until that queue is empty.
  const sessionParts = useMemo(() => {
    if (!startFlow) return { reviews: deckFor(data, partition), news: [] as Word[] };
    if (mode === "unlimited") {
      const now = Date.now();
      const reviews = (bookWords ?? [])
        .filter(
          (w) =>
            w.state === "learning" ||
            (w.state === "review" && w.dueAt && new Date(w.dueAt).getTime() <= now),
        )
        .sort(
          (a, b) =>
            (a.dueAt ? new Date(a.dueAt).getTime() : 0) -
            (b.dueAt ? new Date(b.dueAt).getTime() : 0),
        );
      const news = (bookWords ?? []).filter((w) => w.state === "queued" || w.state === "new");
      return { reviews, news };
    }
    return { reviews: dueReviews(data), news: data.partitions.new };
  }, [data, partition, startFlow, mode, bookWords]);
  const buildQueue = useCallback(
    () =>
      (startFlow
        ? interleaveSession(sessionParts.reviews, sessionParts.news)
        : sessionParts.reviews
      ).map((w) => w.id),
    [startFlow, sessionParts],
  );

  const [queue, setQueue] = useState<number[]>(() => deckFor(data, partition).map((w) => w.id));
  const [doneCount, setDoneCount] = useState(0);
  const [sessionGrades, setSessionGrades] = useState<Record<Grade, number>>({
    unknown: 0,
    fuzzy: 0,
    known: 0,
    mastered: 0,
  });
  // Daily quota of genuinely new words; only 单词初记 grades other than
  // 已掌握 advance it. Server responses carry the authoritative count.
  const [quotaCount, setQuotaCount] = useState(data.today.newLearned);
  const [pendingReplacement, setPendingReplacement] = useState(0);
  const [replacementNote, setReplacementNote] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Completion page: 继续学习 is preparing the next group, or found
  // there is no next group to open.
  const [continuing, setContinuing] = useState(false);
  const [continueUnavailable, setContinueUnavailable] = useState(false);
  const countedRef = useRef<Set<number>>(new Set());
  const fuzzyRequeuesRef = useRef<Map<number, number>>(new Map());
  const noteTimer = useRef<number | null>(null);
  const [revealed, setRevealed] = useState(false);
  // True while resetting to a new card's front, so the flip back is
  // instant instead of animating in reverse.
  const [flipInstant, setFlipInstant] = useState(true);
  // After grading, the card flips on to the next card's front:
  // "edge" = rotating 180deg -> 270deg with the graded word frozen
  // on display; at edge-on the word swaps, then "front" rotates
  // 270deg -> 360deg onto the next card's front. The queue itself
  // advances immediately (so a replacement word arriving mid-flip
  // is never lost); only the displayed word is frozen for leg one.
  const [advancing, setAdvancing] = useState<false | "edge" | "front">(false);
  const advancingRef = useRef(false);
  const [frozenId, setFrozenId] = useState<number | null>(null);
  const advanceTimers = useRef<number[]>([]);
  const autoplayedRef = useRef<number | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const busyRef = useRef(false);
  const seenRef = useRef<Set<number>>(new Set());

  const currentId = queue[0];
  const current = currentId != null ? allWords.get(currentId) : undefined;
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  // Word actually painted on the card: the graded word stays frozen
  // during the first leg of the flip-to-next, then the next word
  // takes over at edge-on.
  const displayCurrent =
    advancing === "edge" && frozenId != null ? allWords.get(frozenId) : current;

  // Card-front display choices for this direction (settings checkboxes).
  // The primary text stays large and centred; when it is hidden the
  // secondary text is promoted to the large line, and the small line
  // only shows when both text elements are on. Back is unaffected.
  const cardFront = normalizeCardFront(data.settings.cardFront);
  const frontPronunciation = cardFront[direction].pronunciation;
  const showFrontMain = direction === "zh" ? cardFront.zh.hanzi : cardFront.ja.kana;
  const showFrontSub = direction === "zh" ? cardFront.zh.pinyin : cardFront.ja.romaji;
  const frontPrimary = !displayCurrent
    ? ""
    : direction === "zh"
      ? showFrontMain
        ? displayCurrent.headword
        : displayCurrent.reading
      : showFrontMain
        ? displayCurrent.reading
        : displayCurrent.romanization;
  const frontSecondary =
    displayCurrent && showFrontMain && showFrontSub
      ? direction === "zh"
        ? displayCurrent.reading
        : displayCurrent.romanization
      : null;

  // Before 开始， keep the sheet's counts in sync with the latest overview
  // (e.g. after raising the daily goal in settings from the sheet).
  useEffect(() => {
    if (started) return;
    setQueue(buildQueue());
    setQuotaCount(data.today.newLearned);
  }, [data, buildQueue, started]);

  // Preload only this session's word recordings in the background
  // (capped: an unlimited queue can hold the whole book).
  const initialQueue = useRef(queue).current;
  useEffect(() => {
    preloadWordAudio(initialQueue.slice(0, 40).map((id) => allWords.get(id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Example-sentence audio loads as each card becomes current, just before
  // the answer (and its example) is revealed.
  useEffect(() => {
    if (current?.exampleAudioFile) preloadAudio([current.exampleAudioFile]);
  }, [current]);

  const grade = useMutation({
    mutationFn: async (args: { wordId: number; grade: Grade; firstToday: boolean }) =>
      api.gradeWord({ wordId: args.wordId, grade: args.grade, today, firstToday: args.firstToday }),
    onSuccess: (result, args) => {
      setSaveError(null);
      setQuotaCount(result.newLearned);
      if (args.grade === "mastered") {
        setPendingReplacement((n) => Math.max(0, n - 1));
        // Unlimited already contains every remaining word; a drawn
        // replacement would duplicate a queued card.
        if (result.replacement && modeRef.current !== "unlimited") {
          const replacement = result.replacement;
          setExtraWords((m) => new Map(m).set(replacement.id, replacement));
          setQueue((q) => (q.includes(replacement.id) ? q : [...q, replacement.id]));
          preloadWordAudio([replacement]);
          setReplacementNote(true);
          if (noteTimer.current) window.clearTimeout(noteTimer.current);
          noteTimer.current = window.setTimeout(() => setReplacementNote(false), 2600);
        }
      }
    },
    onError: (_error, args) => {
      if (args.grade === "mastered") setPendingReplacement((n) => Math.max(0, n - 1));
      setSaveError(t.gradeSaveFail);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["overview", today] }),
  });

  const record = useMutation({
    mutationFn: async (seconds: number) => api.recordStudy({ today, seconds }),
    onError: () => {},
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["overview", today] }),
  });
  const recordRef = useRef(record.mutate);
  recordRef.current = record.mutate;

  // Periodic study-time flush, counting only once the session has started.
  useEffect(() => {
    if (!started) return;
    const startedAt = Date.now();
    let flushed = 0;
    const tick = window.setInterval(() => {
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      if (secs - flushed >= 15) {
        recordRef.current(secs - flushed);
        flushed = secs;
      }
    }, 1000);
    return () => {
      window.clearInterval(tick);
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      if (secs - flushed > 0) recordRef.current(secs - flushed);
    };
  }, [started]);

  // No card timer: the front stays until the user taps the card to
  // flip it (swipe grading works after the flip). Each new card
  // starts on its front with an instant reset — except mid
  // flip-to-next, where the advance timers own the reset (the queue
  // has already moved on while the graded word is still flipping).
  useEffect(() => {
    if (advancingRef.current) return;
    setFlipInstant(true);
    setRevealed(false);
    const raf = window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => setFlipInstant(false)),
    );
    return () => window.cancelAnimationFrame(raf);
  }, [started, currentId]);

  useEffect(
    () => () => {
      if (noteTimer.current) window.clearTimeout(noteTimer.current);
      for (const timer of advanceTimers.current) window.clearTimeout(timer);
    },
    [],
  );

  // Tapping the front flips to the back; once flipped the card
  // cannot flip back — only grading advances. Nothing flips on a
  // timer.
  const revealNow = useCallback(() => {
    if (advancingRef.current || busyRef.current) return;
    setRevealed(true);
  }, []);

  // After the flip completes, auto-play the word's original recording
  // (never the example sentence), falling back to Japanese TTS inside
  // playWordAudio. The flip is always a user tap, so autoplay is
  // gesture-backed; the speaker button still replays manually.
  useEffect(() => {
    if (!revealed) {
      autoplayedRef.current = null;
      return;
    }
    // Grading before the autoplay fires cancels it: the old word
    // must not start speaking over the flip to the next card.
    if (advancing) return;
    if (!current || autoplayedRef.current === current.id) return;
    const word = current;
    const timer = window.setTimeout(() => {
      autoplayedRef.current = word.id;
      playWordAudio(word);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [revealed, current, advancing]);

  const doGrade = useCallback(
    (g: Grade) => {
      if (currentId == null || busyRef.current) return;
      busyRef.current = true;
      const firstToday = !seenRef.current.has(currentId);
      seenRef.current.add(currentId);
      const gradedWord = allWords.get(currentId);
      const isNewWord = gradedWord?.state === "new" || gradedWord?.state === "queued";
      if (isNewWord && !countedRef.current.has(currentId)) {
        if (g === "mastered") {
          // Already known: does not advance today's quota; in today
          // mode a replacement is drawn and appended on response.
          if (modeRef.current === "today" && quotaCount < data.today.goal)
            setPendingReplacement((n) => n + 1);
        } else {
          countedRef.current.add(currentId);
          setQuotaCount((n) => Math.min(data.today.goal, n + 1));
        }
      }
      grade.mutate({ wordId: currentId, grade: g, firstToday });
      // The queue advances at once (a replacement word arriving
      // mid-flip appends safely), but the graded word stays frozen
      // on the card while it flips on: 180deg -> 270deg edge-on,
      // swap to the next word, then 270deg -> 360deg onto its
      // front. No fly-off, no drag. The busy guard is held for the
      // whole flip so one tap/swipe cannot grade two cards.
      advancingRef.current = true;
      setFrozenId(currentId);
      setAdvancing("edge");
      // 不认识 reoccurs after 3 cards, 模糊 after 8 (max twice per
      // session, then it counts as done for today); 认识/已掌握 leave.
      const requeue = requeueAfterGrade(
        queue,
        g,
        fuzzyRequeuesRef.current.get(currentId) ?? 0,
      );
      fuzzyRequeuesRef.current.set(currentId, requeue.fuzzyRequeues);
      setQueue(requeue.queue);
      if (requeue.done) setDoneCount((c) => c + 1);
      setSessionGrades((s) => ({ ...s, [g]: s[g] + 1 }));
      const finishAdvance = () => {
        // 360deg and 0deg are the same picture: reset instantly
        // (invisible) so the next front -> back flip starts clean.
        setFlipInstant(true);
        setAdvancing(false);
        advancingRef.current = false;
        setFrozenId(null);
        busyRef.current = false;
        window.requestAnimationFrame(() =>
          window.requestAnimationFrame(() => setFlipInstant(false)),
        );
      };
      advanceTimers.current = [
        window.setTimeout(() => {
          // Edge-on: neither face is readable, so swap the word now.
          setRevealed(false);
          if (currentIdRef.current == null) {
            // Session over (or waiting on a replacement word): the
            // card flips away edge-on and completion / drawing
            // takes over from here.
            finishAdvance();
            return;
          }
          setAdvancing("front");
          advanceTimers.current.push(window.setTimeout(finishAdvance, 300));
        }, 300),
      ];
    },
    [currentId, grade, queue, allWords, quotaCount, data.today.goal],
  );

  // Tapping a grade button plays its tone, vibrates and flips the
  // card on to the next card's front (see doGrade).
  const handleGradeTap = useCallback(
    (g: Grade) => {
      if (currentId == null || busyRef.current) return;
      playGradeSound(g);
      vibrateForGrade(g);
      doGrade(g);
    },
    [currentId, doGrade],
  );

  // Swipe grading is gesture detection only: the card itself never
  // translates or tilts (Figma flip is the only card motion).
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (busyRef.current) return;
    dragStart.current = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart.current) return;
    const dx = e.clientX - dragStart.current.x;
    const dy = e.clientY - dragStart.current.y;
    dragStart.current = null;
    if (revealed && Math.abs(dx) >= 72 && Math.abs(dx) > Math.abs(dy)) {
      const g = dx > 0 ? "known" : "unknown";
      playGradeSound(g);
      vibrateForGrade(g);
      doGrade(g);
    } else {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && !revealed) {
        revealNow();
      }
    }
  };

  const finished = currentId == null && pendingReplacement === 0;
  const celebratedRef = useRef(false);
  useEffect(() => {
    // Wait for the last card to finish flipping away edge-on before
    // the completion sound/confetti, so they land with the page.
    if (!started || !finished || advancing || celebratedRef.current) return;
    const graded =
      sessionGrades.unknown + sessionGrades.fuzzy + sessionGrades.known + sessionGrades.mastered;
    if (graded === 0) return;
    celebratedRef.current = true;
    playCelebrationSound();
    try {
      navigator.vibrate?.([30, 60, 30, 60, 60]);
    } catch {
      // Haptics are a nicety.
    }
  }, [started, finished, advancing, sessionGrades]);
  // Completion-page stats for this group: 记忆次数 counts every grade
  // (a word graded 不认识 comes back and is graded again), 晋级词数 the
  // words graded 认识 and moved up the memory curve, 已掌握词数 the
  // words graded 已掌握 and taken out of rotation. 认识/已掌握 remove
  // the word from the queue, so those grade counts are word counts.
  const memoryCount =
    sessionGrades.unknown + sessionGrades.fuzzy + sessionGrades.known + sessionGrades.mastered;
  const promotedCount = sessionGrades.known;
  const masteredCount = sessionGrades.mastered;
  const handleContinue = useCallback(async () => {
    if (continuing) return;
    setContinuing(true);
    try {
      const opened = await onContinue();
      if (!opened) setContinueUnavailable(true);
    } finally {
      setContinuing(false);
    }
  }, [continuing, onContinue]);
  const isNewDeck = partition === "new";
  // Header counts cards completed in this session; replacement words drawn
  // for skipped already-known words extend the total as they arrive.
  // In unlimited mode the total is the whole remaining book queue.
  const sessionTotal = doneCount + queue.length + pendingReplacement;
  const progressPct = sessionTotal ? (doneCount / sessionTotal) * 100 : 0;
  const reviewCount = sessionParts.reviews.length;
  const newCount = sessionParts.news.length;
  const unlimitedLoading = mode === "unlimited" && !bookWords && !bookLoadFailed;
  const chipLabel = displayCurrent
    ? `${displayCurrent.state === "new" ? t.newWord : t.reviewWord}${displayCurrent.freq ? ` · ${displayCurrent.book} ${displayCurrent.freq}` : direction === "zh" ? ` · ${bookExam(displayCurrent.book)} ${bookLevel(displayCurrent.book)}` : ""}`
    : isNewDeck
      ? t.newWord
      : t.reviewWord;

  const header = (
    <header className="mx-auto w-full max-w-[1180px] px-5 pb-1 pt-safe md:px-9">
      <div className="relative flex items-center justify-between pt-4">
        <Logo />
        <div className="absolute left-1/2 hidden -translate-x-1/2 text-center sm:block">
          <p className="eyebrow">
            {bookTitle(t, data.settings.currentBook)} · {metaTitle}
          </p>
          <p
            className="mt-1 text-[15px] font-semibold tabular-nums text-[var(--text)]"
            aria-label={t.completedAria(doneCount, sessionTotal)}
          >
            {doneCount} / {sessionTotal}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[15px] font-semibold tabular-nums text-[var(--text)] sm:hidden" aria-label={t.completedAria(doneCount, sessionTotal)}>
            {doneCount} / {sessionTotal}
          </span>
          <AppearanceToggle data={data} today={today} t={t} theme={theme} onThemeChange={onThemeChange} />
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            aria-label={t.openSettings}
            className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
          >
            <Settings size={18} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onExit}
            aria-label={t.endSession}
            className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
          >
            <X size={19} strokeWidth={2.2} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="mx-auto mt-5 h-1.5 w-full max-w-xl overflow-hidden rounded-full bg-[var(--progress-track)]">
        <div
          className="progress-fill h-full rounded-full bg-[#779be7]"
          style={{ width: `${Math.min(100, progressPct)}%` }}
        />
      </div>
    </header>
  );


  return (
    <div className="relative bg-[var(--study-bg)] text-[var(--text)]">
      <OneScreen>
        {!started ? (
          <>
            <header className="bg-[var(--backdrop)] px-5 pb-1 pt-safe">
              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={onExit}
                  aria-label={t.closeHome}
                  className="speaker-btn flex h-11 w-11 items-center justify-center rounded-full text-[var(--text-2)]"
                >
                  <X size={26} strokeWidth={2.2} />
                </button>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  aria-label={t.openSettings}
                  className="speaker-btn flex h-11 w-11 items-center justify-center rounded-full text-[var(--text-2)]"
                >
                  <Settings size={24} aria-hidden="true" />
                </button>
              </div>
            </header>
            <OneScreen.Fill>
              <div className="relative h-full bg-[var(--backdrop)]">
                <div
                  aria-hidden="true"
                  className="absolute inset-x-5 bottom-0 top-3 rounded-t-[32px] border border-[var(--border)] bg-[var(--ghost)]"
                >
                  <span className="absolute left-1/2 top-9 -translate-x-1/2 rounded-full bg-[var(--chip)] px-3.5 py-1 text-sm font-medium text-[var(--text-2)]">
                    {isNewDeck ? t.newWord : t.reviewWord}
                  </span>
                </div>
                <section
                  aria-label={t.planAria}
                  className="sheet-up absolute inset-x-0 bottom-0 rounded-t-[28px] bg-[var(--surface)] px-6 pb-safe pt-3 shadow-[0_-8px_32px_rgba(0,0,0,0.12)]"
                >
                  <span aria-hidden="true" className="mx-auto block h-1.5 w-12 rounded-full bg-[var(--faint)]" />
                  <h2 className="mt-6 text-[28px] font-bold leading-tight text-[var(--text)]">
                    {startFlow ? t.planTitle : t.todayPlan}
                  </h2>
                  {startFlow && (
                    <div className="mt-4 grid grid-cols-2 gap-2 rounded-full bg-[var(--surface-2)] p-1.5" role="group" aria-label={t.planTitle}>
                      {(
                        [
                          { value: "today", label: t.modeToday },
                          { value: "unlimited", label: t.modeUnlimited },
                        ] as const
                      ).map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={mode === option.value}
                          onClick={() => setMode(option.value)}
                          className={`rounded-full py-3 text-[15px] font-semibold transition-colors ${
                            mode === option.value
                              ? "bg-[#779be7] text-white shadow-[0_8px_20px_rgba(119,155,231,0.4)]"
                              : "text-[var(--dim)]"
                          }`}
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                  )}
                  <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
                    {startFlow
                      ? mode === "unlimited"
                        ? `${t.modeUnlimitedSub} · ${t.unlimitedBookLine(data.learnedCount, data.total)}`
                        : `${t.modeTodaySub}${t.planSubNew(quotaCount, data.today.goal)}`
                      : `${metaTitle}${t.planSubDue}`}
                  </p>
                  {startFlow && (
                    <p className="mt-1 text-sm tabular-nums text-[var(--dim)]">
                      {unlimitedLoading
                        ? t.dictLoading
                        : bookLoadFailed && mode === "unlimited"
                          ? t.dictLoadFail
                          : t.sessionMixLine(reviewCount, newCount)}
                    </p>
                  )}
                  <div className="mt-5 grid grid-cols-2 gap-3.5">
                    <div className="rounded-[24px] bg-[var(--tile-mint)] px-4 py-6 text-center">
                      <p className="text-base font-semibold text-[var(--tile-mint-text)]">{t.dueReview}</p>
                      <p className="mt-2 text-5xl font-bold tabular-nums text-[var(--tile-mint-text)]">{reviewCount}</p>
                    </div>
                    <div className="rounded-[24px] bg-[var(--tile-lav)] px-4 py-6 text-center">
                      <p className="text-base font-semibold text-[var(--tile-lav-text)]">{t.newWord}</p>
                      <p className="mt-2 text-5xl font-bold tabular-nums text-[var(--tile-lav-text)]">{newCount}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStarted(true)}
                    disabled={queue.length === 0 || unlimitedLoading}
                    aria-label={t.startPlanAria(metaTitle)}
                    className="btn-3d mb-7 mt-6 h-14 w-full rounded-full bg-[#779be7] text-lg font-bold text-white disabled:opacity-40"
                  >
                    {t.startBtn}
                  </button>
                </section>
              </div>
            </OneScreen.Fill>
          </>
        ) : (
          <>
            {/* The completion page stands on its own — no count header
                or progress bar above the medal. */}
            {(!finished || advancing === "edge") && header}
            <OneScreen.Fill>
              {!current && pendingReplacement > 0 && advancing !== "edge" ? (
                <div className="flex h-full flex-col items-center justify-center px-8 text-center">
                  <p className="text-lg font-medium text-[var(--dim)]">{t.drawingReplacement}</p>
                </div>
              ) : (finished && advancing !== "edge") || !displayCurrent ? (
                /* Completion page, after the user's reference photo but
                   simpler: medal, 完成， one row of this group's stats,
                   and 结束学习 / 继续学习 at the bottom. No emoji and
                   no self-test picker. */
                <section
                  aria-label={t.groupDoneAria}
                  className="relative mx-auto flex h-full w-full max-w-md flex-col px-6 pb-safe pt-safe text-center"
                >
                  <Confetti />
                  <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center py-6">
                    <div className="complete-medal">
                      <CompletionMedal />
                    </div>
                    <h2 className="complete-rise mt-6 text-[28px] font-bold leading-tight tracking-wide text-[var(--text)]" style={{ animationDelay: "0.15s" }}>
                      {t.complete}
                    </h2>
                    <p className="complete-rise mt-3 max-w-sm text-[15px] leading-relaxed text-[var(--ink-2)]" style={{ animationDelay: "0.22s" }}>
                      {t.completeAffirm(promotedCount, masteredCount)}
                    </p>
                    <dl
                      aria-label={t.groupStatsAria(memoryCount, promotedCount, masteredCount)}
                      className="complete-rise mt-8 grid w-full grid-cols-3 divide-x divide-[var(--border)]" style={{ animationDelay: "0.3s" }}
                    >
                      <div className="px-2">
                        <dd className="text-[28px] font-bold leading-tight tabular-nums text-[var(--text)]">
                          {memoryCount}
                          <span className="ml-1 text-sm font-medium text-[var(--dim)]">{t.timesUnit}</span>
                        </dd>
                        <dt className="mt-1 text-sm text-[var(--dim)]">{t.memory}</dt>
                      </div>
                      <div className="px-2">
                        <dd className="text-[28px] font-bold leading-tight tabular-nums text-[var(--text)]">
                          {promotedCount}
                          <span className="ml-1 text-sm font-medium text-[var(--dim)]">{t.wordsUnit(0).replace(/^0\s*/, "")}</span>
                        </dd>
                        <dt className="mt-1 text-sm text-[var(--dim)]">{t.promoted}</dt>
                      </div>
                      <div className="px-2">
                        <dd className="text-[28px] font-bold leading-tight tabular-nums text-[var(--text)]">
                          {masteredCount}
                          <span className="ml-1 text-sm font-medium text-[var(--dim)]">{t.wordsUnit(0).replace(/^0\s*/, "")}</span>
                        </dd>
                        <dt className="mt-1 text-sm text-[var(--dim)]">{t.mastered}</dt>
                      </div>
                    </dl>
                  </div>
                  <p className="complete-rise pb-4 text-sm leading-relaxed text-[var(--ink-3)]" style={{ animationDelay: "0.38s" }}>
                    {t.completeTomorrow(data.stats.streak)}
                  </p>
                  {(mode === "unlimited" || !canContinue || continueUnavailable) && (
                    <p role="status" className="pb-3 text-sm text-[var(--dim)]">
                      {t.noNextGroup}
                    </p>
                  )}
                  <div className="complete-rise relative flex shrink-0 flex-col gap-3 pb-6" style={{ animationDelay: "0.45s" }}>
                    <button
                      type="button"
                      onClick={onExit}
                      aria-label={t.endStudyAria}
                      className="home-entry h-14 w-full rounded-full bg-[var(--surface)] text-lg font-semibold text-[var(--text-2)] shadow-[var(--panel-shadow)]"
                    >
                      {t.endStudy}
                    </button>
                    <button
                      type="button"
                      onClick={handleContinue}
                      disabled={mode === "unlimited" || !canContinue || continuing || continueUnavailable}
                      aria-label={
                        mode === "unlimited" || !canContinue || continueUnavailable ? t.continueNoneAria : t.continueAria
                      }
                      className="start-btn h-14 w-full rounded-full bg-[#779be7] text-lg font-semibold text-white disabled:opacity-40"
                    >
                      {t.continueStudy}
                    </button>
                  </div>
                </section>
              ) : (
                <div className="flex h-full min-h-0 flex-col items-center justify-center px-5 py-3">
                  {/* Card + hint + grading buttons centred as one
                      group: slack splits above/below the group and
                      the buttons stay right under the card. */}
                  <div className="flex min-h-0 w-full shrink justify-center">
                  <div
                    className={`study-card study-card-sized relative w-full max-w-[620px] ${revealed || advancing ? "flipped cursor-default" : ""} ${advancing === "edge" ? "flip-to-next-edge pointer-events-none" : advancing === "front" ? "flip-to-next-front pointer-events-none" : ""}`}
                    onPointerDown={onPointerDown}
                    onPointerUp={onPointerUp}
                    onPointerCancel={() => {
                      dragStart.current = null;
                    }}
                    role="button"
                    aria-label={revealed ? t.cardBackAria(displayCurrent.headword, displayCurrent.meaning) : t.cardFrontAria(direction === "zh" ? displayCurrent.headword : displayCurrent.reading)}
                  >
                                        <div className={`card-flip ${flipInstant ? "card-flip-instant" : ""}`}>
                      {/* Front: white, centred word */}
                      <div
                        aria-hidden={revealed}
                        className={`card-face card-face-front absolute inset-0 rounded-[32px] border border-[var(--border)] bg-[var(--card-front)] ${revealed ? "pointer-events-none" : ""}`}
                      >
                        <div className="relative flex h-full flex-col items-center justify-center overflow-hidden p-6 text-center sm:p-8">
                          <span className="absolute left-1/2 top-6 max-w-[calc(100%-8.5rem)] -translate-x-1/2 truncate whitespace-nowrap rounded-full bg-[var(--accent-tint)] px-3.5 py-1 text-sm font-semibold text-[var(--accent-deep)]">
                            {chipLabel}
                          </span>
                          <span className="absolute right-5 top-5">
                            <FavouriteButton
                              word={displayCurrent}
                              favourite={data.favourites.includes(`${displayCurrent.book}:${displayCurrent.id}`)}
                              t={t}
                              variant="cardFront"
                              tabIndex={revealed || advancing ? -1 : 0}
                            />
                          </span>
                          <p className="eyebrow">{t.tapToReveal}</p>
                          <p
                            className={`${wordFont(direction)} mt-5 whitespace-nowrap text-center font-semibold leading-tight tracking-[0.02em] text-[var(--card-front-word)]`} lang={direction === "ja" ? "ja" : "zh-CN"}
                            style={{
                              fontSize:
                                frontPrimary.length > 9
                                  ? 32
                                  : frontPrimary.length > 7
                                    ? 38
                                    : frontPrimary.length > 6
                                      ? 44
                                      : frontPrimary.length > 5
                                        ? 52
                                        : frontPrimary.length > 4
                                          ? 60
                                          : frontPrimary.length > 3
                                            ? 68
                                            : 76,
                            }}
                          >
                            {direction === "zh" && showFrontMain ? (
                              <ToneHanzi word={displayCurrent} coloured={data.settings.toneColours} />
                            ) : (
                              frontPrimary
                            )}
                          </p>
                          {frontSecondary && (
                            <p className="mt-3 max-w-full truncate text-xl font-medium tracking-wide text-[var(--dim)]">{frontSecondary}</p>
                          )}
                          {frontPronunciation && (
                            <button
                              type="button"
                              aria-label={t.speakAria(displayCurrent.reading)}
                              tabIndex={revealed || advancing ? -1 : 0}
                              onPointerDown={(e) => e.stopPropagation()}
                              onPointerUp={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                autoplayedRef.current = displayCurrent.id;
                                playWordAudio(displayCurrent);
                              }}
                              className="speaker-btn mt-6 flex shrink-0 items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-6 py-3 text-sm font-semibold text-[var(--accent-deep)]"
                            >
                              <Volume2 size={19} aria-hidden="true" />
                              {t.playPronunciation}
                            </button>
                          )}
                        </div>
                      </div>
                      {/* Back: solid blue, left-aligned meaning first */}
                      <div
                        aria-hidden={!revealed}
                        className={`card-face card-face-back absolute inset-0 rounded-[32px] text-white ${revealed ? "" : "pointer-events-none"}`}
                        style={{ backgroundColor: "var(--card-back)" }}
                      >
                        <div className="flex h-full flex-col overflow-hidden p-6 sm:p-8 md:p-10">
                          <div className="flex items-start justify-between gap-3">
                            <p className="text-xs font-bold uppercase tracking-[0.18em] text-white/70">
                              {direction === "ja" ? t.meaningZh : t.meaningJa}
                            </p>
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="max-w-[10rem] truncate whitespace-nowrap rounded-full bg-white/20 px-3 py-1 text-xs font-bold">
                                {chipLabel}
                              </span>
                              <FavouriteButton
                                word={displayCurrent}
                                favourite={data.favourites.includes(`${displayCurrent.book}:${displayCurrent.id}`)}
                                t={t}
                                variant="cardBack"
                                tabIndex={revealed && !advancing ? 0 : -1}
                              />
                            </span>
                          </div>
                          <p
                            className={`${meaningFont(direction)} mt-2.5 line-clamp-2 text-[26px] font-semibold leading-snug md:text-[34px]`} lang={direction === "ja" ? "zh-CN" : "ja"}
                            style={{ fontFamily: "Georgia, 'Noto Serif SC', 'Noto Serif JP', serif" }}
                          >
                            {displayCurrent.meaning}
                          </p>
                          <div className="my-4 border-t border-white/20 md:my-5" />
                          <p className="text-xs font-bold uppercase tracking-[0.18em] text-white/70">
                            {direction === "ja" ? t.kanjiLabel : t.hanziLabel}
                          </p>
                          <div className="mt-2 flex max-w-full items-center gap-2">
                            <p
                              className={`${wordFont(direction)} min-w-0 truncate whitespace-nowrap font-semibold leading-tight`} lang={direction === "ja" ? "ja" : "zh-CN"}
                              style={{ fontSize: displayCurrent.headword.length > 5 ? 28 : displayCurrent.headword.length > 3 ? 32 : 36 }}
                            >
                              <ToneHanzi word={displayCurrent} coloured={data.settings.toneColours} />
                            </p>
                            <button
                              type="button"
                              aria-label={t.speakAria(displayCurrent.reading)}
                              tabIndex={revealed && !advancing ? 0 : -1}
                              onPointerDown={(e) => e.stopPropagation()}
                              onPointerUp={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                autoplayedRef.current = displayCurrent.id;
                                playWordAudio(displayCurrent);
                              }}
                              className="speaker-btn flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/20 text-white"
                            >
                              <Volume2 size={20} aria-hidden="true" />
                            </button>
                          </div>
                          <p className={`${wordFont(direction)} mt-1.5 line-clamp-1 text-base font-medium leading-snug text-white/90`} lang={direction === "ja" ? "ja" : "zh-CN"}>
                            {displayCurrent.reading}
                            {direction === "ja" && (
                              <span className="ml-2.5 text-[15px] font-normal text-white/70">{displayCurrent.romanization}</span>
                            )}
                          </p>
                          {(displayCurrent.accent || displayCurrent.pos) && (
                            <p className="mt-1 line-clamp-1 text-[13px] leading-snug text-white/70">
                              {displayCurrent.accent && <span>{t.accent} {displayCurrent.accent}</span>}
                              {displayCurrent.accent && displayCurrent.pos && <span> · </span>}
                              {displayCurrent.pos && <span>{displayCurrent.pos}</span>}
                            </p>
                          )}
                          {displayCurrent.example && (
                            <div className="mt-auto min-h-0 pt-4">
                              <div className="rounded-2xl bg-white/10 p-4 sm:p-5">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-bold uppercase tracking-[0.18em] text-white/70">{t.example}</span>
                                  <button
                                    type="button"
                                    tabIndex={revealed && !advancing ? 0 : -1}
                                    aria-label={t.speakExample}
                                    onPointerDown={(e) => e.stopPropagation()}
                                    onPointerUp={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      playExampleAudio(displayCurrent);
                                    }}
                                    className="speaker-btn tap-44 flex h-8 w-8 items-center justify-center rounded-full bg-white/20 text-white"
                                  >
                                    <Volume2 size={17} aria-hidden="true" />
                                  </button>
                                </div>
                                <p className={`${wordFont(direction)} mt-2 line-clamp-3 text-[15px] leading-relaxed`} lang={direction === "ja" ? "ja" : "zh-CN"}>
                                  {displayCurrent.example}
                                </p>
                                {displayCurrent.exampleMeaning && (
                                  <p className={`${meaningFont(direction)} mt-1 line-clamp-2 text-sm leading-relaxed text-white/80`} lang={direction === "ja" ? "zh-CN" : "ja"}>
                                    {displayCurrent.exampleMeaning}
                                  </p>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                  </div>
                  <p
                    aria-hidden={revealed || !!advancing}
                    className={`mt-1.5 flex h-5 shrink-0 items-center gap-1.5 text-sm font-medium leading-5 text-[var(--faint)] transition-opacity duration-150 ${revealed || advancing ? "opacity-0" : "opacity-100"}`}
                  >
                    <Hand size={16} aria-hidden="true" />
                    {t.tapCardFlip}
                  </p>
                  {/* Grading buttons, part of the centred group and
                      mounted for the whole card (invisible pre-flip,
                      height reserved) so flipping never moves or
                      resizes the card. On reveal they fade up with a
                      slight stagger; on grading they fade out while
                      the card flips to the next front. */}
            {started && displayCurrent && (!finished || advancing === "edge") && (
              <footer
                aria-hidden={!revealed || !!advancing}
                className={`w-full max-w-[620px] shrink-0 ${
                  revealed && !advancing ? "" : "pointer-events-none"
                }`}
              >
                <div className="pt-1">
                  <div
                    role="group"
                    aria-label={t.gradeGroupAria}
                    className={`grid grid-cols-2 gap-3 transition-[opacity,transform] duration-200 md:grid-cols-4 ${
                      revealed && !advancing ? "translate-y-0 opacity-100" : "translate-y-2 opacity-0"
                    }`}
                  >
                    {gradeSegments(t).map((seg, segIndex) => {
                      return (
                        <button
                          key={seg.grade}
                          type="button"
                          onClick={() => handleGradeTap(seg.grade)}
                          disabled={!revealed || !!advancing}
                          tabIndex={revealed && !advancing ? 0 : -1}
                          aria-label={seg.aria}
                          style={
                            revealed && !advancing
                              ? { animationDelay: `${segIndex * 45}ms` }
                              : undefined
                          }
                          className={`grade-btn rounded-full border py-3.5 text-base font-semibold leading-tight ${seg.pillClass} ${
                            revealed && !advancing ? "grade-fade-up" : ""
                          }`}
                        >
                          {seg.label}
                          <span className="mt-0.5 block text-xs font-semibold opacity-70">{seg.hint}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </footer>
            )}
                </div>
              )}
            </OneScreen.Fill>

          </>
        )}
      </OneScreen>

      {saveError ? (
        <p
          role="alert"
          className="pointer-events-none fixed bottom-28 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-full bg-[#e5484d] px-4 py-2 text-sm font-medium text-white shadow-lg"
        >
          {saveError}
        </p>
      ) : (
        replacementNote && (
          <p
            role="status"
            className="pointer-events-none fixed bottom-28 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-full bg-[#232946]/90 px-4 py-2 text-sm font-medium text-white shadow-lg"
          >
            {t.replacementNote}
          </p>
        )
      )}
      {settingsOpen && (
        <SettingsPanel data={data} today={today} t={t} lang={lang} onClose={() => setSettingsOpen(false)} onLanguageChange={onLanguageChange} />
      )}
    </div>
  );
}
