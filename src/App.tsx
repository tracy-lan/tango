import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { OneScreen } from "./onescreen";
import {
  ArrowLeftRight,
  BarChart3,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Dumbbell,
  Hand,
  Home,
  Keyboard,
  Lightbulb,
  LogOut,
  NotebookPen,
  Play,
  Settings,
  Shuffle,
  SkipForward,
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
} from "./api";
import { STRINGS, type Direction, type Strings, type UiLanguage } from "./i18n";
import { cmnSyllableUrls, cmnWordUrls, hanziTones } from "./cmnAudio";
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
type PartitionKey = "new" | "learning" | "review";
type Grade = "unknown" | "fuzzy" | "known" | "mastered";
type Appearance = "light" | "dark";

const DAILY_GOAL_OPTIONS = [5, 10, 15, 20, 30, 40, 50] as const;
const COUNTDOWN_OPTIONS = [0, 3, 5, 8, 10] as const;
type DailyGoal = (typeof DAILY_GOAL_OPTIONS)[number];
type CountdownSeconds = (typeof COUNTDOWN_OPTIONS)[number];

// Partition titles in the current UI language. Words on the longer
// part of the memory curve (review) have no home button any more —
// the studied-words list covers them — but the start button still
// falls back to these cards once new/trouble words are done.
function partitionTitle(t: Strings, partition: PartitionKey): string {
  return partition === "new"
    ? t.partitionNew
    : partition === "learning"
      ? t.partitionLearning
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
// before) made the countdown-triggered auto-play reject on the phone,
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

function FreqChip({ book, freq }: { book: string; freq: string | null }) {
  if (!freq) return null;
  return (
    <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] font-medium leading-4 text-[var(--dim)]">
      {book} {freq}
    </span>
  );
}

type View =
  | { kind: "home" }
  | { kind: "stats" }
  | { kind: "me" }
  // `session` distinguishes one group from the next when 继续学习 on
  // the completion page opens another group in the same partition, so
  // the deck remounts with a fresh queue and fresh session stats.
  | { kind: "deck"; partition: PartitionKey; autoStart?: boolean; session?: number }
  // Word lists, no flashcards: everything studied so far, or the
  // 错词本 (words graded 不认识/模糊 most often, worst first).
  | { kind: "wordList"; list: "studied" | "mistakes" }
  // 拼写练习： see the Chinese meaning, type the Japanese word.
  | { kind: "spelling" };

export function App() {
  const [today] = useState(todayKey);
  const [view, setView] = useState<View>({ kind: "home" });
  const queryClient = useQueryClient();
  // Google/GitHub login + cloud sync (src/sync.ts). Inert when the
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
    try {
      window.localStorage.setItem("tango-appearance", theme);
    } catch {
      // Storage is only a loading-screen nicety.
    }
  }, [theme]);

  if (overview.isPending) {
    return (
      <div data-theme={theme} className="flex min-h-screen items-center justify-center bg-[var(--bg)] text-[var(--dim)]">
        {t.loading}
      </div>
    );
  }
  if (overview.error || !overview.data) {
    return (
      <div data-theme={theme} className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[var(--bg)] px-6 text-center text-[var(--text)]">
        <p>{t.loadFail}</p>
        <button
          type="button"
          className="rounded-full bg-[var(--surface)] px-5 py-2"
          onClick={() => overview.refetch()}
        >
          {t.reload}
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
    const nextPartition: PartitionKey | null =
      deckFor(fresh, "new").length > 0
        ? "new"
        : deckFor(fresh, "learning").length > 0
          ? "learning"
          : deckFor(fresh, "review").length > 0
            ? "review"
            : null;
    if (!nextPartition) return false;
    setView({
      kind: "deck",
      partition: nextPartition,
      autoStart: true,
      session: currentSession + 1,
    });
    return true;
  };
  const canContinue =
    deckFor(data, "new").length > 0 ||
    deckFor(data, "learning").length > 0 ||
    deckFor(data, "review").length > 0;

  return (
    <div data-theme={theme} className="bg-[var(--bg)] text-[var(--text)]">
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
          onThemeChange={setThemeOverride}
          onLanguageChange={setLangOverride}
        />
      ) : view.kind === "wordList" ? (
        <WordListView
          list={view.list}
          data={data}
          t={t}
          onBack={() => setView({ kind: "home" })}
        />
      ) : view.kind === "spelling" ? (
        <SpellingView data={data} today={today} t={t} onExit={() => setView({ kind: "home" })} />
      ) : (
        <>
          <TopNav view={view} auth={auth} t={t} onOpen={(v) => setView(v)} />
          {view.kind === "stats" ? (
            <StatsView data={data} today={today} t={t} lang={lang} />
          ) : view.kind === "me" ? (
            <MeView data={data} today={today} auth={auth} t={t} lang={lang} onThemeChange={setThemeOverride} onLanguageChange={setLangOverride} />
          ) : (
            <HomeView data={data} today={today} auth={auth} t={t} lang={lang} onOpen={(v) => setView(v)} onThemeChange={setThemeOverride} onLanguageChange={setLangOverride} />
          )}
          <BottomNav view={view} t={t} onOpen={(v) => setView(v)} />
        </>
      )}
    </div>
  );
}

/* ---------------------------------- Home ---------------------------------- */

function HomeView({
  data,
  today,
  auth,
  t,
  lang,
  onOpen,
  onThemeChange,
  onLanguageChange,
}: {
  data: Overview;
  today: string;
  auth: AuthState;
  t: Strings;
  lang: UiLanguage;
  onOpen: (v: View) => void;
  onThemeChange: (t: Appearance | null) => void;
  onLanguageChange: (l: UiLanguage | null) => void;
}) {
  const direction = bookDirection(data.settings.currentBook);
  const [bookPickerOpen, setBookPickerOpen] = useState(false);
  // The two actions that matter on the front page: 开始背词 (today's new
  // words) and 复习 (words the user has been having trouble with —
  // 不认识/模糊 in 强化复习 plus reviews that are due). Below them, two
  // smaller buttons open word lists (no flashcards): 已学词 — every
  // word studied so far (已掌握 words are filterable inside it) — and
  // 错词本， the words graded 不认识/模糊 most often.
  const newDeck = deckFor(data, "new");
  const troubleDeck = deckFor(data, "learning");
  const reviewDeck = deckFor(data, "review");
  // 开始背词 always leads somewhere useful: new words first, then trouble
  // words, then the longer-cycle reviews once today's new words are done.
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
  // Current vocabulary book progress: words already gone through are the
  // ones graded at least once （复习中 + 记忆中 + 已掌握）; words still
  // queued or pending in 单词初记 have not been gone through yet.
  const mistakesCount = [
    ...data.partitions.new,
    ...data.partitions.learning,
    ...data.partitions.review,
    ...data.partitions.mastered,
  ].filter((w) => w.unknownCount + w.fuzzyCount > 0).length;
  // 拼写练习 draws on 已学词； before anything is studied it falls back
  // to today's new words so the mode works from day one.
  const spellingPool = spellingPoolFor(data);
  const currentBook = data.settings.currentBook;
  const wentThrough = data.learnedCount;
  const bookPct = data.total ? Math.round((wentThrough / data.total) * 1000) / 10 : 0;

  return (
    <div className="bg-[var(--bg)] text-[var(--text)]">
      <div className="flex h-dvh flex-col overflow-hidden min-[900px]:h-auto min-[900px]:min-h-[calc(100dvh-65px)] min-[900px]:overflow-visible">
        <main className="mx-auto flex h-full w-full max-w-xl flex-col px-5 pb-24 pt-safe min-[900px]:grid min-[900px]:max-w-6xl min-[900px]:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)] min-[900px]:grid-rows-[auto_1fr] min-[900px]:gap-x-6 min-[900px]:px-8 min-[900px]:pb-10">
          <div className="flex items-center justify-between pt-3 min-[900px]:hidden">
            <h1 className="text-[22px] font-semibold tracking-wide">Tango</h1>
            <div className="flex items-center gap-2">
              <AccountButton auth={auth} t={t} onClick={() => onOpen({ kind: "me" })} />
              <button
                type="button"
                onClick={() => onOpen({ kind: "me" })}
                aria-label={t.openSettings}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--dim)]"
              >
                <Settings size={18} aria-hidden="true" />
              </button>
            </div>
          </div>

          <section
            aria-label={t.bookStatsAria}
            className="mt-4 rounded-3xl bg-[var(--surface)] px-4 py-4 shadow-[var(--panel-shadow)] min-[900px]:col-start-1 min-[900px]:mt-6 min-[900px]:px-6 min-[900px]:py-6"
          >
            <div className="flex gap-4">
              {/* Book cover for the vocabulary book currently being studied. */}
              <div
                aria-hidden="true"
                className="relative flex w-16 shrink-0 flex-col items-center justify-center self-stretch overflow-hidden rounded-l-md rounded-r-xl bg-[var(--accent)] px-2 py-3 text-center text-[var(--on-accent)]"
              >
                <span className="absolute inset-y-0 left-1.5 w-px bg-white/40" />
                <span className="text-[10px] font-semibold tracking-[0.3em]">{bookExam(currentBook)}</span>
                <span className="mt-1 text-[28px] font-bold leading-none">{bookLevel(currentBook)}</span>
                <span className="mt-1.5 text-[11px] tracking-[0.2em]">{t.wordBook}</span>
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-lg font-semibold leading-tight">{bookTitle(t, currentBook)}</h2>
                  <button
                    type="button"
                    onClick={() => setBookPickerOpen(true)}
                    aria-label={t.changeBookAria}
                    className="flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-sm font-medium text-[var(--text-2)]"
                  >
                    <ArrowLeftRight size={15} aria-hidden="true" />
                    {t.changeBook}
                  </button>
                </div>
                <div className="mt-3 flex items-baseline justify-between gap-2">
                  <p className="text-sm text-[var(--dim)]">
                    {t.learned}{" "}
                    <span className="text-base font-semibold tabular-nums text-[var(--text)]">
                      {wentThrough}
                    </span>{" "}
                    / {t.wordsUnit(data.total)}
                  </p>
                  <p className="text-sm font-medium tabular-nums text-[var(--accent)]">{bookPct}%</p>
                </div>
                <div
                  role="progressbar"
                  aria-label={t.bookProgressAria(wentThrough, data.total)}
                  aria-valuemin={0}
                  aria-valuemax={data.total}
                  aria-valuenow={wentThrough}
                  className="mt-1.5 h-2 overflow-hidden rounded-full bg-[var(--surface-2)]"
                >
                  <div
                    className="h-full rounded-full bg-[var(--accent)] transition-all duration-300"
                    style={{ width: `${Math.min(100, bookPct)}%` }}
                  />
                </div>
              </div>
            </div>
            <div className="my-3.5 border-t border-dashed border-[var(--border)]" />
            <dl className="flex items-start justify-between gap-2 px-2 text-center">
              <div className="whitespace-nowrap">
                <dd className="text-[15px] font-semibold tabular-nums">
                  {data.today.newLearned}/{data.today.goal}
                </dd>
                <dt className="mt-0.5 text-xs text-[var(--dim)]">{t.todayNew}</dt>
              </div>
              <div>
                <dd className="text-[15px] font-semibold tabular-nums">{data.today.reviews}</dd>
                <dt className="mt-0.5 text-xs text-[var(--dim)]">{t.todayMemory}</dt>
              </div>
              <div>
                <dd className="text-[15px] font-semibold tabular-nums">
                  {formatDuration(data.today.seconds)}
                </dd>
                <dt className="mt-0.5 text-xs text-[var(--dim)]">{t.todayTime}</dt>
              </div>
            </dl>
          </section>

          <div className="min-h-0 flex-1 overflow-hidden min-[900px]:overflow-visible">
            <section aria-label={t.startSectionAria} className="flex h-full flex-col gap-3 py-4 min-[900px]:col-start-1">
              {/* The one obvious place to press to begin: 开始背词 —
                  white like the rest, standing out by its blue play
                  icon and larger title rather than sheer size. It sits
                  at about the 复习 button's height (never taller than
                  the book summary above), so the three rows read as
                  one harmonious stack. */}
              <button
                type="button"
                disabled={startPartition == null}
                aria-label={
                  startPartition == null ? t.startNoneAria : t.startAria(startSubtitle)
                }
                onClick={() => {
                  if (startPartition)
                    onOpen({ kind: "deck", partition: startPartition, autoStart: true });
                }}
                className="flex min-h-0 flex-[0.94] items-center justify-center gap-3.5 rounded-[28px] bg-[var(--surface)] px-6 py-4 text-left shadow-[var(--panel-shadow)] transition-opacity disabled:opacity-45"
              >
                <span
                  aria-hidden="true"
                  className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)]"
                >
                  <Play size={24} fill="currentColor" aria-hidden="true" />
                </span>
                <span className="min-w-0">
                  <span className="block text-[26px] font-bold leading-tight tracking-wide">
                    {t.start}
                  </span>
                  <span className="mt-0.5 block text-sm font-medium tabular-nums text-[var(--dim)]">
                    {startSubtitle}
                  </span>
                </span>
              </button>

              {/* 复习： the words that have been giving trouble — graded
                  不认识/模糊， plus reviews that have come due. */}
              <button
                type="button"
                disabled={troubleDeck.length === 0}
                aria-label={
                  troubleDeck.length === 0 ? t.reviewNoneAria : t.reviewAria(troubleDeck.length)
                }
                onClick={() => onOpen({ kind: "deck", partition: "learning", autoStart: true })}
                className="flex min-h-0 flex-[0.94] items-center gap-4 rounded-[28px] bg-[var(--surface)] px-6 py-4 text-left shadow-[var(--panel-shadow)] transition-opacity disabled:opacity-45"
              >
                <span
                  aria-hidden="true"
                  className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full"
                  style={{ backgroundColor: "var(--icon-learning-bg)" }}
                >
                  <Dumbbell size={24} aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[22px] font-bold leading-tight tracking-wide">{t.review}</span>
                  <span className="mt-0.5 block text-sm tabular-nums text-[var(--dim)]">
                    {troubleDeck.length === 0
                      ? t.reviewNone
                      : t.reviewSub(troubleDeck.length)}
                  </span>
                </span>
                <ChevronRight size={22} aria-hidden="true" className="shrink-0 text-[var(--faint)]" />
              </button>

              {/* 拼写练习 (type the Japanese for a Chinese meaning) plus
                  the two word lists, kept small and quiet below the
                  flashcard actions. */}
              <div className="grid min-h-0 flex-[1.14] grid-cols-3 gap-3">
                <button
                  type="button"
                  disabled={spellingPool.length === 0}
                  aria-label={
                    spellingPool.length === 0
                      ? t.spellingNoneAria
                      : t.spellingAria(spellingPool.length, direction)
                  }
                  onClick={() => onOpen({ kind: "spelling" })}
                  className="flex min-h-0 flex-col items-center justify-center gap-1.5 rounded-[28px] bg-[var(--surface)] px-2 py-3 text-center shadow-[var(--panel-shadow)] transition-opacity disabled:opacity-45"
                >
                  <span
                    aria-hidden="true"
                    className="flex h-10 w-10 items-center justify-center rounded-full"
                    style={{
                      backgroundColor: "var(--tile-mint)",
                      color: "var(--tile-mint-text)",
                    }}
                  >
                    <Keyboard size={20} aria-hidden="true" />
                  </span>
                  <span className="text-[16px] font-semibold leading-tight tracking-wide">{t.spelling}</span>
                  <span className="text-[13px] text-[var(--dim)]">{t.spellingSub(direction)}</span>
                </button>
                <button
                  type="button"
                  aria-label={t.studiedAria(data.learnedCount)}
                  onClick={() => onOpen({ kind: "wordList", list: "studied" })}
                  className="flex min-h-0 flex-col items-center justify-center gap-1.5 rounded-[28px] bg-[var(--surface)] px-2 py-3 text-center shadow-[var(--panel-shadow)]"
                >
                  <span
                    aria-hidden="true"
                    className="flex h-10 w-10 items-center justify-center rounded-full"
                    style={{ backgroundColor: "var(--icon-review-bg)" }}
                  >
                    <BookOpen size={20} aria-hidden="true" />
                  </span>
                  <span className="text-[16px] font-semibold leading-tight tracking-wide">{t.studied}</span>
                  <span className="text-sm tabular-nums text-[var(--dim)]">{t.wordsUnit(data.learnedCount)}</span>
                </button>
                <button
                  type="button"
                  aria-label={t.mistakesAria(mistakesCount)}
                  onClick={() => onOpen({ kind: "wordList", list: "mistakes" })}
                  className="flex min-h-0 flex-col items-center justify-center gap-1.5 rounded-[28px] bg-[var(--surface)] px-2 py-3 text-center shadow-[var(--panel-shadow)]"
                >
                  <span
                    aria-hidden="true"
                    className="flex h-10 w-10 items-center justify-center rounded-full"
                    style={{
                      backgroundColor: "var(--tile-red)",
                      color: "var(--grade-unknown-text)",
                    }}
                  >
                    <NotebookPen size={20} aria-hidden="true" />
                  </span>
                  <span className="text-[16px] font-semibold leading-tight tracking-wide">{t.mistakes}</span>
                  <span className="text-sm tabular-nums text-[var(--dim)]">{t.wordsUnit(mistakesCount)}</span>
                </button>
              </div>
            </section>
          </div>
          <aside className="hidden min-[900px]:col-start-2 min-[900px]:row-span-2 min-[900px]:row-start-1 min-[900px]:mt-6 min-[900px]:flex min-[900px]:flex-col min-[900px]:gap-4">
            <StatsPreview data={data} t={t} onOpen={() => onOpen({ kind: "stats" })} />
            <WordOfDayCard data={data} t={t} />
          </aside>
        </main>
      </div>
      {bookPickerOpen && (
        <BookPicker data={data} today={today} t={t} onClose={() => setBookPickerOpen(false)} />
      )}
    </div>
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
  return (
    <span aria-hidden="true" style={{ width: size, height: size, fontSize: size * 0.45 }}
      className="flex shrink-0 items-center justify-center rounded-full bg-[var(--accent)] font-semibold text-[var(--on-accent)]">
      {name.slice(0, 1).toUpperCase()}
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
          className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface)]">
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-[var(--dim)] border-t-transparent" />
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={t.loginAria}
        className="flex h-9 items-center gap-1.5 rounded-full bg-[var(--surface)] px-3.5 text-sm font-medium text-[var(--text-2)]"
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
      className="flex h-9 max-w-[150px] items-center gap-2 rounded-full bg-[var(--surface)] py-1 pl-1 pr-3 text-sm font-medium text-[var(--text-2)]"
    >
      <UserAvatar auth={auth} size={28} />
      <span className="truncate">{displayName}</span>
    </button>
  );
}

function GoogleLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" className="shrink-0">
      <path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.6 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z" />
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
            className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--dim)]"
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
              {user.provider === "google"
                ? t.providerAccount("Google")
                : user.provider === "github"
                  ? t.providerAccount("GitHub")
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
                onClick={() => void signIn("google")}
                className="flex w-full items-center justify-center gap-2.5 rounded-2xl bg-[var(--surface-2)] px-4 py-3 font-medium text-[var(--text)] transition-opacity disabled:opacity-45"
              >
                <GoogleLogo />
                {busy === "google" ? t.redirecting : t.providerLogin("Google")}
              </button>
              <button
                type="button"
                disabled={!auth.configured || busy !== null}
                onClick={() => void signIn("github")}
                className="flex w-full items-center justify-center gap-2.5 rounded-2xl bg-[var(--surface-2)] px-4 py-3 font-medium text-[var(--text)] transition-opacity disabled:opacity-45"
              >
                <GitHubLogo />
                {busy === "github" ? t.redirecting : t.providerLogin("GitHub")}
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
            className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--dim)]"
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
  onThemeChange,
  onLanguageChange,
  embedded = false,
}: {
  data: Overview;
  today: string;
  t: Strings;
  lang: UiLanguage;
  onClose: () => void;
  embedded?: boolean;
  onThemeChange: (t: Appearance | null) => void;
  onLanguageChange: (l: UiLanguage | null) => void;
}) {
  const queryClient = useQueryClient();
  const [dailyGoal, setDailyGoal] = useState<DailyGoal>(
    (DAILY_GOAL_OPTIONS as readonly number[]).includes(data.settings.dailyGoal)
      ? (data.settings.dailyGoal as DailyGoal)
      : 20,
  );
  const [countdownSeconds, setCountdownSeconds] = useState<CountdownSeconds>(
    (COUNTDOWN_OPTIONS as readonly number[]).includes(data.settings.countdownSeconds)
      ? (data.settings.countdownSeconds as CountdownSeconds)
      : 5,
  );
  const [appearance, setAppearance] = useState<Appearance>(data.settings.appearance);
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

  const save = useMutation({
    mutationFn: async (next: {
      dailyGoal: DailyGoal;
      countdownSeconds: CountdownSeconds;
      appearance: Appearance;
      language: UiLanguage;
      cardFront: CardFrontDisplay;
      cardsGoal: number;
      sounds: boolean;
      toneColours: boolean;
    }) => api.updateSettings({ today, ...next }),
    onSuccess: () => setSaveError(null),
    onError: () => {
      setSaveError(t.settingsSaveFail);
      setDailyGoal(data.settings.dailyGoal as DailyGoal);
      setCountdownSeconds(data.settings.countdownSeconds as CountdownSeconds);
      setAppearance(data.settings.appearance);
      setLanguage(data.settings.language);
      setCardFront(normalizeCardFront(data.settings.cardFront));
      setCardsGoal(data.settings.cardsGoal);
      setSounds(data.settings.sounds);
      setToneColours(data.settings.toneColours);
      onThemeChange(null);
      onLanguageChange(null);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["overview", today] }),
  });

  const current = () => ({ dailyGoal, countdownSeconds, appearance, language, cardFront, cardsGoal, sounds, toneColours });
  const chooseGoal = (goal: DailyGoal) => {
    if (goal === dailyGoal || save.isPending) return;
    setDailyGoal(goal);
    save.mutate({ ...current(), dailyGoal: goal });
  };
  const chooseCountdown = (seconds: CountdownSeconds) => {
    if (seconds === countdownSeconds || save.isPending) return;
    setCountdownSeconds(seconds);
    save.mutate({ ...current(), countdownSeconds: seconds });
  };
  const chooseAppearance = (next: Appearance) => {
    if (next === appearance || save.isPending) return;
    setAppearance(next);
    onThemeChange(next);
    save.mutate({ ...current(), appearance: next });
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
      className={`flex cursor-pointer items-center gap-2.5 rounded-full px-3.5 py-2 text-sm font-medium transition-colors ${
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
    `rounded-full px-3.5 py-2 text-sm font-medium tabular-nums transition-colors disabled:opacity-50 ${
      selected ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface-2)] text-[var(--dim)]"
    }`;

  const body = (
    <>
        {!embedded && (
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">{t.settings}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t.closeSettings}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--dim)]"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        )}

        <section aria-label={t.language} className="mt-5">
          <h3 className="font-medium">{t.language}</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">{t.languageDesc}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {(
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
            ))}
          </div>
        </section>

        <section aria-label={t.appearance} className="mt-6">
          <h3 className="font-medium">{t.appearance}</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            {t.appearanceDesc}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {(
              [
                { value: "light", label: t.light, aria: t.lightMode },
                { value: "dark", label: t.dark, aria: t.darkMode },
              ] as const
            ).map((option) => (
              <button
                key={option.value}
                type="button"
                disabled={save.isPending}
                aria-pressed={option.value === appearance}
                aria-label={option.aria}
                onClick={() => chooseAppearance(option.value)}
                className={optionClass(option.value === appearance)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </section>

        <section aria-label={t.newWordsGoal} className="mt-6">
          <h3 className="font-medium">{t.newWordsGoal}</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            {t.dailyGoalDesc}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {DAILY_GOAL_OPTIONS.map((goal) => (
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
            ))}
          </div>
        </section>

        <section aria-label={t.countdown} className="mt-6">
          <h3 className="font-medium">{t.countdown}</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            {t.countdownDesc}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {COUNTDOWN_OPTIONS.map((seconds) => (
              <button
                key={seconds}
                type="button"
                disabled={save.isPending}
                aria-pressed={seconds === countdownSeconds}
                aria-label={seconds === 0 ? t.countdownOffAria : t.countdownAria(seconds)}
                onClick={() => chooseCountdown(seconds)}
                className={optionClass(seconds === countdownSeconds)}
              >
                {seconds === 0 ? t.countdownOff : t.seconds(seconds)}
              </button>
            ))}
          </div>
          {saveError && (
            <p role="alert" className="mt-3 text-sm font-medium text-[#e5484d]">
              {saveError}
            </p>
          )}
        </section>

        <section aria-label={t.cardsGoalSetting} className="mt-6">
          <h3 className="font-medium">{t.cardsGoalSetting}</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">{t.cardsGoalDesc}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {[10, 20, 30, 50, 100].map((goal) => (
              <button key={goal} type="button" disabled={save.isPending}
                aria-pressed={goal === cardsGoal} aria-label={t.cardsGoalAria(0, goal)}
                onClick={() => chooseCardsGoal(goal)}
                className={optionClass(goal === cardsGoal)}>
                {goal}
              </button>
            ))}
          </div>
        </section>

        <ToggleRow label={t.sounds} desc={t.soundsDesc} checked={sounds} disabled={save.isPending} onToggle={toggleSounds} />
        {direction === "zh" && (
          <ToggleRow label={t.toneColours} desc={t.toneColoursDesc} checked={toneColours} disabled={save.isPending} onToggle={toggleToneColours} />
        )}

        {direction === "ja" && (
        <section aria-label={t.cardFrontJa} className="mt-6 pb-4">
          <h3 className="font-medium">{t.cardFrontJa}</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">{t.cardFrontJaDesc}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {checkboxRow(t.showKana, cardFront.ja.kana, cardFront.ja.kana && !cardFront.ja.romaji, () =>
              toggleCardFront("ja", "kana"),
            )}
            {checkboxRow(t.showPronunciation, cardFront.ja.pronunciation, false, () =>
              toggleCardFront("ja", "pronunciation"),
            )}
            {checkboxRow(t.showRomaji, cardFront.ja.romaji, cardFront.ja.romaji && !cardFront.ja.kana, () =>
              toggleCardFront("ja", "romaji"),
            )}
          </div>
        </section>
        )}

        {direction === "zh" && (
        <section aria-label={t.cardFrontZh} className="mt-6 pb-4">
          <h3 className="font-medium">{t.cardFrontZh}</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">{t.cardFrontZhDesc}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {checkboxRow(t.showPronunciation, cardFront.zh.pronunciation, false, () =>
              toggleCardFront("zh", "pronunciation"),
            )}
            {checkboxRow(t.showHanzi, cardFront.zh.hanzi, cardFront.zh.hanzi && !cardFront.zh.pinyin, () =>
              toggleCardFront("zh", "hanzi"),
            )}
            {checkboxRow(t.showPinyin, cardFront.zh.pinyin, cardFront.zh.pinyin && !cardFront.zh.hanzi, () =>
              toggleCardFront("zh", "pinyin"),
            )}
          </div>
        </section>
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

function FlameIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <path
        fill="var(--flame)"
        d="M12 2c.6 3.2-.4 5.2-1.8 7C8.9 10.7 7.5 12.2 7.5 15a4.5 4.5 0 0 0 9 0c0-1.6-.7-2.8-1.5-4-.3 1-.9 1.8-1.8 2.3.4-3.7-.2-8.2-1.2-11.3ZM12 22a7 7 0 0 1-7-7c0-3 1.7-5.2 3.2-7.1C9.8 5.9 11 4.2 11.2 2c3.4 2.2 5 5.4 4.7 9 .8-.6 1.4-1.5 1.8-2.6 1.4 1.9 2.3 4 2.3 6.6a7 7 0 0 1-7 7Z"
      />
    </svg>
  );
}

function GoalRing({ done, goal, t, size = 44 }: { done: number; goal: number; t: Strings; size?: number }) {
  const pct = goal > 0 ? Math.min(1, done / goal) : 0;
  const r = (size - 6) / 2;
  const c = 2 * Math.PI * r;
  return (
    <span
      role="img"
      aria-label={t.cardsGoalAria(done, goal)}
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} className="-rotate-90" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--surface-2)" strokeWidth="5" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--green)"
          strokeWidth="5"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - pct)}
        />
      </svg>
    </span>
  );
}

const NAV_ITEMS = [
  { kind: "home", icon: Home },
  { kind: "stats", icon: BarChart3 },
  { kind: "me", icon: User },
] as const;

function navLabel(t: Strings, kind: (typeof NAV_ITEMS)[number]["kind"]): string {
  return kind === "home" ? t.navHome : kind === "stats" ? t.navStats : t.navMe;
}

function TopNav({
  view,
  auth,
  t,
  onOpen,
}: {
  view: View;
  auth: AuthState;
  t: Strings;
  onOpen: (v: View) => void;
}) {
  return (
    <header className="sticky top-0 z-10 hidden border-b border-[var(--border)] bg-[var(--bg)]/90 backdrop-blur min-[900px]:block">
      <div className="mx-auto flex h-16 w-full max-w-6xl items-center gap-8 px-8">
        <button
          type="button"
          onClick={() => onOpen({ kind: "home" })}
          className="flex items-center gap-2.5 text-[22px] font-bold tracking-wide"
          aria-label="Tango"
        >
          <img src="/icon.webp" alt="" width={34} height={34} className="rounded-[9px]" />
          Tango
        </button>
        <nav aria-label="Tango" className="flex items-center gap-1.5">
          {NAV_ITEMS.map((item) => {
            const active = view.kind === item.kind;
            const Icon = item.icon;
            return (
              <button
                key={item.kind}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => onOpen({ kind: item.kind })}
                className={`flex items-center gap-2 rounded-full px-4 py-2 text-[15px] font-semibold transition-colors ${
                  active
                    ? "bg-[var(--green-soft)] text-[var(--green)]"
                    : "text-[var(--dim)] hover:text-[var(--text)]"
                }`}
              >
                <Icon size={18} aria-hidden="true" />
                {navLabel(t, item.kind)}
              </button>
            );
          })}
        </nav>
        <div className="ml-auto">
          <AccountButton auth={auth} t={t} onClick={() => onOpen({ kind: "me" })} />
        </div>
      </div>
    </header>
  );
}

function BottomNav({ view, t, onOpen }: { view: View; t: Strings; onOpen: (v: View) => void }) {
  return (
    <nav
      aria-label="Tango"
      className="fixed inset-x-0 bottom-0 z-10 border-t border-[var(--border)] bg-[var(--surface)]/95 pb-safe backdrop-blur min-[900px]:hidden"
    >
      <div className="mx-auto grid max-w-xl grid-cols-3 px-4">
        {NAV_ITEMS.map((item) => {
          const active = view.kind === item.kind;
          const Icon = item.icon;
          return (
            <button
              key={item.kind}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onOpen({ kind: item.kind })}
              className={`flex flex-col items-center gap-0.5 py-2.5 text-xs font-semibold ${
                active ? "text-[var(--green)]" : "text-[var(--dim)]"
              }`}
            >
              <Icon size={22} aria-hidden="true" />
              {navLabel(t, item.kind)}
            </button>
          );
        })}
      </div>
    </nav>
  );
}

function ToggleRow({
  label,
  desc,
  checked,
  disabled,
  onToggle,
}: {
  label: string;
  desc: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <section aria-label={label} className="mt-6 flex items-center gap-4">
      <div className="min-w-0 flex-1">
        <h3 className="font-medium">{label}</h3>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">{desc}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={onToggle}
        className={`relative h-8 w-[52px] shrink-0 rounded-full transition-colors disabled:opacity-50 ${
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
    </section>
  );
}

const TONE_COLOURS = ["", "#d92d20", "#e8930c", "#1d9e63", "#3d5afe", "#8a8fa3"];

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

function WordOfDayCard({ data, t }: { data: Overview; t: Strings }) {
  const [shown, setShown] = useState(false);
  const word = data.stats.wordOfDay;
  if (!word) return null;
  return (
    <section
      aria-label={t.wordOfDay}
      className="rounded-3xl bg-[var(--surface)] px-5 py-5 shadow-[var(--panel-shadow)]"
    >
      <h3 className="text-sm font-semibold tracking-wide text-[var(--dim)]">{t.wordOfDay}</h3>
      <button
        type="button"
        className="mt-3 flex w-full items-center gap-4 text-left"
        aria-label={`${t.wordOfDay} ${word.headword}`}
        onClick={() => {
          setShown(true);
          playWordAudio(word);
        }}
      >
        <span className="jp-serif text-4xl font-semibold leading-tight">
          <ToneHanzi word={word} coloured={data.settings.toneColours} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-medium text-[var(--text-2)]">
            {word.reading}
            {word.direction === "ja" && (
              <span className="ml-2 text-sm font-normal text-[var(--dim)]">{word.romanization}</span>
            )}
          </span>
          <span className="mt-0.5 block truncate text-sm text-[var(--dim)]">
            {shown ? word.meaning : t.tapFlip}
          </span>
        </span>
        <Volume2 size={20} aria-hidden="true" className="shrink-0 text-[var(--dim)]" />
      </button>
    </section>
  );
}

function StatsPreview({ data, t, onOpen }: { data: Overview; t: Strings; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t.statsTitle}
      className="rounded-3xl bg-[var(--surface)] px-5 py-5 text-left shadow-[var(--panel-shadow)]"
    >
      <span className="flex items-center justify-between gap-3">
        <span className="text-sm font-semibold tracking-wide text-[var(--dim)]">{t.statsTitle}</span>
        <ChevronRight size={18} aria-hidden="true" className="text-[var(--faint)]" />
      </span>
      <span className="mt-4 flex items-center gap-3">
        <span
          className="flex items-center gap-1.5 rounded-full bg-[var(--surface-2)] px-3.5 py-2 font-bold tabular-nums"
          aria-label={t.streakAria(data.stats.streak)}
        >
          <FlameIcon /> {data.stats.streak}
        </span>
        <span className="flex items-center gap-2.5 rounded-full bg-[var(--surface-2)] py-1 pl-1 pr-4 font-bold tabular-nums">
          <GoalRing done={data.stats.cardsToday} goal={data.stats.cardsGoal} t={t} size={36} />
          {data.stats.cardsToday}/{data.stats.cardsGoal}
          <span className="text-sm font-medium text-[var(--dim)]">{t.cardsUnit}</span>
        </span>
      </span>
      <span className="mt-5 grid grid-cols-2 gap-3">
        <span className="rounded-2xl bg-[var(--tile-mint)] px-4 py-3.5">
          <span className="block text-2xl font-bold tabular-nums text-[var(--tile-mint-text)]">
            {data.stats.totalLearned}
          </span>
          <span className="mt-0.5 block text-[13px] text-[var(--tile-mint-text)]">{t.wordsKnown}</span>
        </span>
        <span className="rounded-2xl bg-[var(--tile-lav)] px-4 py-3.5">
          <span className="block text-2xl font-bold tabular-nums text-[var(--tile-lav-text)]">
            {data.stats.totalMastered}
          </span>
          <span className="mt-0.5 block text-[13px] text-[var(--tile-lav-text)]">{t.wordsMastered}</span>
        </span>
      </span>
    </button>
  );
}

function Heatmap({ data, t }: { data: Overview; t: Strings }) {
  const days = data.activity;
  // Pad the front so columns are whole Sunday-start weeks.
  const first = days[0] ? new Date(`${days[0].day}T00:00:00`).getDay() : 0;
  const cells: ({ day: string; reviews: number } | null)[] = [
    ...Array.from({ length: first }, () => null),
    ...days,
  ];
  const level = (reviews: number) =>
    reviews === 0 ? 0 : reviews < 5 ? 1 : reviews < 10 ? 2 : reviews < 20 ? 3 : 4;
  const colours = ["var(--surface-2)", "#bfe8d2", "#7fd6a8", "#35b878", "var(--green)"];
  return (
    <section
      aria-label={t.heatmapTitle}
      className="rounded-3xl bg-[var(--surface)] px-5 py-5 shadow-[var(--panel-shadow)]"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="font-semibold">{t.heatmapTitle}</h3>
        <span className="flex items-center gap-1.5 text-xs text-[var(--dim)]">
          {t.heatmapLess}
          {colours.map((c) => (
            <span key={c} aria-hidden="true" className="h-3 w-3 rounded-[3px]" style={{ backgroundColor: c }} />
          ))}
          {t.heatmapMore}
        </span>
      </div>
      <div className="mt-4 overflow-x-auto pb-1">
        <div
          className="grid w-max grid-flow-col gap-[3px]"
          style={{ gridTemplateRows: "repeat(7, 12px)" }}
          role="img"
          aria-label={t.heatmapTitle}
        >
          {cells.map((cell, i) =>
            cell ? (
              <span
                key={cell.day}
                title={t.heatmapDayAria(cell.day, cell.reviews)}
                className="h-3 w-3 rounded-[3px]"
                style={{ backgroundColor: colours[level(cell.reviews)] }}
              />
            ) : (
              <span key={`pad-${i}`} className="h-3 w-3" />
            ),
          )}
        </div>
      </div>
    </section>
  );
}

function StatsView({ data, t, lang }: { data: Overview; today: string; t: Strings; lang: UiLanguage }) {
  const studyDays = data.activity.filter((d) => d.reviews > 0).length;
  const totalReviews = data.activity.reduce((sum, d) => sum + d.reviews, 0);
  return (
    <main className="mx-auto w-full max-w-xl px-5 pb-28 pt-safe min-[900px]:max-w-6xl min-[900px]:px-8 min-[900px]:pb-12">
      <div className="flex flex-wrap items-end justify-between gap-4 pt-4 min-[900px]:pt-8">
        <div>
          <p className="text-[15px] font-medium text-[var(--dim)]">{dateLine(lang)}</p>
          <h1 className="mt-1 text-[34px] font-bold leading-tight tracking-wide min-[900px]:text-[42px]">
            {greeting(t)}
          </h1>
        </div>
        <div className="flex items-center gap-2.5 pb-1">
          <span
            className="flex items-center gap-1.5 rounded-full bg-[var(--surface)] px-4 py-2.5 font-bold tabular-nums shadow-[var(--panel-shadow)]"
            aria-label={t.streakAria(data.stats.streak)}
          >
            <FlameIcon /> {data.stats.streak}
          </span>
          <span className="flex items-center gap-2.5 rounded-full bg-[var(--surface)] py-1.5 pl-1.5 pr-4 font-bold tabular-nums shadow-[var(--panel-shadow)]">
            <GoalRing done={data.stats.cardsToday} goal={data.stats.cardsGoal} t={t} />
            {data.stats.cardsToday}/{data.stats.cardsGoal}
            <span className="text-sm font-medium text-[var(--dim)]">{t.cardsUnit}</span>
          </span>
        </div>
      </div>

      <div className="mt-6 grid gap-4 min-[900px]:grid-cols-2">
        <section
          aria-label={t.statsTitle}
          className="rounded-3xl bg-[var(--surface)] px-5 py-5 shadow-[var(--panel-shadow)]"
        >
          <h2 className="font-semibold">{t.statsTitle}</h2>
          <dl className="mt-4 grid grid-cols-2 gap-3">
            {[
              { value: data.stats.totalLearned, label: t.wordsKnown },
              { value: data.stats.totalMastered, label: t.wordsMastered },
              { value: `${data.learnedCount}/${data.total}`, label: `${t.currentBookWords} · ${bookTitle(t, data.settings.currentBook)}` },
              { value: data.masteredCount, label: `${t.wordsMastered} · ${bookTitle(t, data.settings.currentBook)}` },
              { value: totalReviews, label: t.totalReviews },
              { value: studyDays, label: t.studyDaysTotal },
            ].map((item) => (
              <div key={item.label} className="rounded-2xl bg-[var(--surface-2)] px-4 py-3.5">
                <dd className="text-2xl font-bold tabular-nums">{item.value}</dd>
                <dt className="mt-0.5 truncate text-[13px] text-[var(--dim)]">{item.label}</dt>
              </div>
            ))}
          </dl>
          <dl className="mt-5 flex items-start justify-between gap-2 px-2 text-center">
            <div>
              <dd className="text-[15px] font-semibold tabular-nums">
                {data.today.newLearned}/{data.today.goal}
              </dd>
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
        <WordOfDayCard data={data} t={t} />
      </div>
      <div className="mt-4">
        <Heatmap data={data} t={t} />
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
  onThemeChange,
  onLanguageChange,
}: {
  data: Overview;
  today: string;
  auth: AuthState;
  t: Strings;
  lang: UiLanguage;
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
  return (
    <main className="mx-auto w-full max-w-xl px-5 pb-28 pt-safe min-[900px]:max-w-6xl min-[900px]:px-8 min-[900px]:pb-12">
      <h1 className="pt-4 text-[30px] font-bold leading-tight tracking-wide min-[900px]:pt-8">
        {t.profileSettings}
      </h1>
      <div className="mt-5 grid items-start gap-4 min-[900px]:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        <section
          aria-label={t.account}
          className="rounded-3xl bg-[var(--surface)] px-5 py-5 shadow-[var(--panel-shadow)]"
        >
          <div className="flex items-center gap-4">
            {user ? (
              <UserAvatar auth={auth} size={56} />
            ) : (
              <span
                aria-hidden="true"
                className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--dim)]"
              >
                <User size={26} />
              </span>
            )}
            <div className="min-w-0">
              <p className="truncate text-lg font-bold">{displayName}</p>
              {user?.email && <p className="truncate text-sm text-[var(--dim)]">{user.email}</p>}
              <p className="mt-0.5 text-sm text-[var(--dim)]" role="status">
                {syncText}
                {user?.provider === "google"
                  ? t.providerAccount("Google")
                  : user?.provider === "github"
                    ? t.providerAccount("GitHub")
                    : ""}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setAccountOpen(true)}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--green-soft)] px-4 py-3 font-semibold text-[var(--green)]"
          >
            {user ? `${t.nickname} · ${t.avatar}` : t.loginSync}
          </button>
          {user && (
            <button
              type="button"
              onClick={() => void signOut()}
              className="mt-2.5 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--surface-2)] px-4 py-3 font-medium text-[var(--text)]"
            >
              <LogOut size={17} aria-hidden="true" />
              {t.signOut}
            </button>
          )}
        </section>
        <section
          aria-label={t.settings}
          className="rounded-3xl bg-[var(--surface)] px-5 py-2 pb-5 shadow-[var(--panel-shadow)]"
        >
          <SettingsPanel
            data={data}
            today={today}
            t={t}
            lang={lang}
            embedded
            onClose={() => {}}
            onThemeChange={onThemeChange}
            onLanguageChange={onLanguageChange}
          />
        </section>
      </div>
      {accountOpen && <AccountSheet auth={auth} t={t} onClose={() => setAccountOpen(false)} />}
    </main>
  );
}


function deckFor(data: Overview, partition: PartitionKey): Word[] {
  const now = Date.now();
  if (partition === "new") return data.partitions.new;
  if (partition === "learning") {
    const due = data.partitions.review.filter((w) => w.dueAt && new Date(w.dueAt).getTime() <= now);
    return [...data.partitions.learning, ...due].sort(
      (a, b) => (a.dueAt ? new Date(a.dueAt).getTime() : 0) - (b.dueAt ? new Date(b.dueAt).getTime() : 0),
    );
  }
  return [...data.partitions.review].sort(
    (a, b) => (a.dueAt ? new Date(a.dueAt).getTime() : Infinity) - (b.dueAt ? new Date(b.dueAt).getTime() : Infinity),
  );
}

/* ------------------------------- Word lists ------------------------------- */

// Where a studied word sits on the memory curve, as shown in 已学词.
const STUDY_STATUS: Record<"learning" | "review" | "mastered", { chipClass: string }> = {
  learning: { chipClass: "bg-[var(--tile-amber)] text-[var(--tile-amber-text)]" },
  review: { chipClass: "bg-[var(--tile-lav)] text-[var(--tile-lav-text)]" },
  mastered: { chipClass: "bg-[var(--tile-mint)] text-[var(--tile-mint-text)]" },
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
  t,
  onBack,
}: {
  list: "studied" | "mistakes";
  data: Overview;
  t: Strings;
  onBack: () => void;
}) {
  const direction = bookDirection(data.settings.currentBook);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StudyStatus | "all">("all");
  const isStudied = list === "studied";
  const title = isStudied ? t.studied : t.mistakes;
  const allWords = useMemo<Word[]>(() => {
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
  }, [data, isStudied]);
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
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <main className="mx-auto w-full max-w-xl px-5 pb-10 pt-safe">
        <div className="flex items-center gap-2 pt-4">
          <button
            type="button"
            onClick={onBack}
            aria-label={t.backHomeAria}
            className="flex items-center gap-1 rounded-full bg-[var(--surface)] py-2 pl-2 pr-4 text-[15px]"
          >
            <ChevronLeft size={18} /> {t.back}
          </button>
          <h2 className="ml-2 text-xl font-semibold">
            {title} · {t.wordsUnit(allWords.length)}
          </h2>
        </div>

        {allWords.length === 0 ? (
          <p className="mt-16 text-center leading-relaxed text-[var(--dim)]">
            {isStudied ? (
              <>
                {t.emptyStudied1}
                <br />
                {t.emptyStudied2}
              </>
            ) : (
              <>
                {t.emptyMistakes1}
                <br />
                {t.emptyMistakes2}
              </>
            )}
          </p>
        ) : (
          <>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={t.searchAria(title)}
              placeholder={t.searchPlaceholder(direction)}
              className="mt-5 w-full rounded-full bg-[var(--surface)] px-5 py-3 text-[15px] text-[var(--text)] shadow-[var(--panel-shadow)] outline-none placeholder:text-[var(--faint)]"
            />
            {!isStudied && (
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
                      className={`rounded-full px-3.5 py-2 text-sm font-medium tabular-nums transition-colors ${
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
              <p className="mt-14 text-center leading-relaxed text-[var(--dim)]">{t.noMatch}</p>
            ) : (
              <ul className="mt-4 divide-y divide-[var(--border)]">
                {visible.map((w) => {
                  const status =
                    w.state === "learning" || w.state === "review" || w.state === "mastered"
                      ? STUDY_STATUS[w.state]
                      : null;
                  return (
                    <li key={w.id} className="flex items-center gap-3 py-3.5">
                      <span className="jp-serif w-24 shrink-0 text-[22px] leading-snug">
                        {w.headword}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-[var(--dim)]">
                          {w.reading} · {w.romanization}
                        </span>
                        <span className="line-clamp-2 text-[15px] leading-snug">{w.meaning}</span>
                        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          {!isStudied && (
                            <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--tile-red)] px-2 py-0.5 text-[11px] font-medium leading-4 tabular-nums text-[var(--grade-unknown-text)]">
                              {t.mistakesBadge(w.unknownCount + w.fuzzyCount, w.unknownCount, w.fuzzyCount)}
                            </span>
                          )}
                          {status && (
                            <span
                              className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium leading-4 ${status.chipClass}`}
                            >
                              {statusLabel(t, w.state as StudyStatus)}
                            </span>
                          )}
                          <FreqChip book={w.book} freq={w.freq} />
                        </span>
                      </span>
                      <button
                        type="button"
                        aria-label={t.speakAria(w.reading)}
                        onClick={() => playWordAudio(w)}
                        className="shrink-0 rounded-full bg-[var(--surface)] p-2.5 text-[var(--dim)]"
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
    </div>
  );
}

/* ------------------------------ 拼写练习 ------------------------------ */

// Words the spelling practice can draw on: everything studied so far
// （复习中 + 记忆中 + 已掌握）; before anything is studied, today's new
// words, so the mode is usable from the first day.
function spellingPoolFor(data: Overview): Word[] {
  const studied = [
    ...data.partitions.learning,
    ...data.partitions.review,
    ...data.partitions.mastered,
  ];
  return studied.length > 0 ? studied : data.partitions.new;
}

const SPELLING_ROUND_SIZE = 20;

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

function shuffleWords(words: Word[]): Word[] {
  const shuffled = [...words];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = shuffled[i];
    const b = shuffled[j];
    if (a != null && b != null) {
      shuffled[i] = b;
      shuffled[j] = a;
    }
  }
  return shuffled;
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
  const direction = bookDirection(data.settings.currentBook);
  const queryClient = useQueryClient();
  // Snapshot the pool on entry so overview refetches mid-round (study
  // time flushes) never reshuffle the questions.
  const [pool] = useState<Word[]>(() => spellingPoolFor(data));
  const [queue, setQueue] = useState<Word[]>(() =>
    shuffleWords(pool).slice(0, SPELLING_ROUND_SIZE),
  );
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
  // Flip mechanics shared with the flashcard deck: .flipping hides the
  // card shadow and shows the thickness edges mid-turn; resetting to
  // the next question's front is instant, with no reverse-flip flash.
  const [flipping, setFlipping] = useState(false);
  const [flipInstant, setFlipInstant] = useState(true);
  // First-attempt results, by word id, for the score and the summary.
  const [firstResults, setFirstResults] = useState<Map<number, boolean>>(new Map());
  const retriedRef = useRef<Set<number>>(new Set());
  const inputRef = useRef<HTMLInputElement>(null);
  const flipTimer = useRef<number | null>(null);

  const current = queue[0];
  const currentId = current?.id;
  const finished = current == null;
  const sessionTotal = doneCount + queue.length;
  const correctCount = [...firstResults.values()].filter(Boolean).length;
  const wrongWords = pool.filter((w) => firstResults.get(w.id) === false);
  // Whether this appearance sends the word to the end of the round:
  // skipped, or missed on the first attempt, and not already retried.
  const willReappear =
    current != null &&
    !retriedRef.current.has(current.id) &&
    (revealedOutcome === "skipped" || firstResults.get(current.id) === false);

  const record = useMutation({
    mutationFn: async (seconds: number) => api.recordStudy({ today, seconds }),
    onError: () => {},
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["overview", today] }),
  });
  const recordRef = useRef(record.mutate);
  recordRef.current = record.mutate;

  // Study time counts toward 今日时长， flushed like a flashcard session.
  useEffect(() => {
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
  }, []);

  // Preload this round's recordings so the answer can play at once.
  useEffect(() => {
    preloadWordAudio(queue);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Example-sentence audio loads as each question becomes current.
  useEffect(() => {
    if (current?.exampleAudioFile) preloadAudio([current.exampleAudioFile]);
  }, [current]);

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
    if (direction === "zh") {
      // Type the Chinese: hanzi, or pinyin (tone marks optional).
      const hanzi = typed.trim().replace(/\s/g, "");
      const pinyin = normalizePinyin(typed);
      if (!hanzi && !pinyin) return false;
      return pool
        .filter((w) => w.meaning === word.meaning)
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
    return pool
      .filter((w) => w.meaning === word.meaning)
      .some(
        (w) =>
          answer === normalizeJapanese(w.headword) ||
          answer === normalizeJapanese(w.reading),
      );
  };

  const recordFirst = (word: Word, correct: boolean) => {
    if (!firstResults.has(word.id)) {
      setFirstResults((m) => new Map(m).set(word.id, correct));
    }
  };

  const triggerShake = () => {
    // Drop the class for a frame so a repeat wrong answer shakes again.
    setShaking(false);
    window.requestAnimationFrame(() => setShaking(true));
  };

  // Flip to the 解析 back and play the word's recording once the card
  // settles (0.7s, matching .card-flip), as in the flashcard deck.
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
    setFlipping(true);
    flipTimer.current = window.setTimeout(() => {
      setFlipping(false);
      playWordAudio(word);
    }, 700);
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
    if (missed) retriedRef.current.add(current.id);
    if (flipTimer.current) window.clearTimeout(flipTimer.current);
    setFlipping(false);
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

  const restart = () => {
    retriedRef.current = new Set();
    setFirstResults(new Map());
    setDoneCount(0);
    setInput("");
    setRevealedOutcome(null);
    setHintShown(false);
    setInputWrong(false);
    setShaking(false);
    setMessage(null);
    setFlipping(false);
    setFlipInstant(true);
    const round = shuffleWords(pool).slice(0, SPELLING_ROUND_SIZE);
    setQueue(round);
    preloadWordAudio(round);
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => setFlipInstant(false)),
    );
  };

  const chipLabel = current
    ? `${t.spelling}${current.freq ? ` · ${current.book} ${current.freq}` : direction === "zh" ? ` · ${bookExam(current.book)} ${bookLevel(current.book)}` : ""}`
    : t.spelling;

  return (
    <div className="relative bg-[var(--bg)] text-[var(--text)]">
      <OneScreen>
        <header className="px-5 pb-1 pt-safe min-[900px]:mx-auto min-[900px]:w-full min-[900px]:max-w-[760px]">
          <div className="relative flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={onExit}
              aria-label={t.endSpelling}
              className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
            >
              <X size={26} strokeWidth={2.2} />
            </button>
            <p
              className="text-[19px] font-bold tabular-nums tracking-wide text-[var(--text)]"
              aria-label={t.spellingProgressAria(doneCount, sessionTotal, correctCount)}
            >
              {doneCount} / {sessionTotal}
            </p>
            <span className="flex h-10 w-10 items-center justify-center" aria-hidden="true" />
          </div>
          <div className="mt-3 h-2.5 overflow-hidden rounded-full bg-[var(--surface-2)]">
            <div
              className="h-full rounded-full bg-[#3d5afe] transition-all duration-300"
              style={{
                width: `${sessionTotal ? Math.min(100, (doneCount / sessionTotal) * 100) : 0}%`,
              }}
            />
          </div>
        </header>

        <OneScreen.Fill scroll={finished}>
          {finished ? (
            <div className="flex min-h-full flex-col items-center justify-center px-8 py-8 text-center">
              <p className="text-2xl font-bold text-[var(--text)]">{t.roundDone}</p>
              <p className="mt-4 text-lg tabular-nums text-[var(--dim)]">
                {t.correctCount}{" "}
                <span className="font-bold text-[var(--tile-mint-text)]">{correctCount}</span>
                {" / "}
                {t.wordsUnit(firstResults.size)}
                {firstResults.size > 0 &&
                  `（${Math.round((correctCount / firstResults.size) * 100)}%）`}
              </p>
              {wrongWords.length > 0 && (
                <div className="mt-7 w-full max-w-md text-left">
                  <p className="text-sm font-medium text-[var(--dim)]">{t.wrongList}</p>
                  <ul className="mt-2 divide-y divide-[var(--border)]">
                    {wrongWords.map((w) => (
                      <li key={w.id} className="flex items-center gap-3 py-2.5">
                        <span className="jp-serif w-24 shrink-0 text-xl leading-snug">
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
                          className="shrink-0 rounded-full bg-[var(--surface)] p-2.5 text-[var(--dim)]"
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
                className="mt-8 h-14 w-full max-w-md rounded-full bg-[#3d5afe] text-lg font-semibold text-white"
              >
                {t.againRound}
              </button>
              <button
                type="button"
                onClick={onExit}
                className="mt-3 h-14 w-full max-w-md rounded-full bg-[var(--surface)] text-lg font-semibold text-[var(--text)] shadow-[var(--panel-shadow)]"
              >
                {t.backHome}
              </button>
            </div>
          ) : (
            <form
              className="flex h-full flex-col px-5 py-4"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              {/* The flipping card. touch-action/cursor override the
                  deck's drag styling: this card is typed on, not
                  dragged, and its back scrolls when the 解析 is long. */}
              <div
                className={`study-card relative min-h-0 flex-1 ${revealedOutcome ? "flipped" : ""} ${flipping ? "flipping" : ""}`}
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
                    className={`card-face card-face-front absolute inset-0 overflow-y-auto rounded-[32px] bg-[var(--surface)] ${revealedOutcome ? "card-face-off pointer-events-none" : ""}`}
                  >
                    <div className="flex min-h-full flex-col px-5 pb-6 pt-5">
                      <div className="flex h-10 items-start justify-center">
                        <span className="mt-1 truncate rounded-full bg-[var(--chip)] px-3.5 py-1 text-sm font-medium text-[var(--text-2)]">
                          {chipLabel}
                        </span>
                      </div>
                      <div className="flex flex-1 flex-col items-center justify-center py-4 text-center">
                        <p className="text-sm text-[var(--dim)]">{t.spellingPrompt(direction)}</p>
                        <p className="mt-2 max-w-md text-[26px] font-semibold leading-snug text-[var(--text)]">
                          {current.meaning}
                        </p>
                        <p className="mt-3 h-5 text-[13px] leading-5 tracking-wide text-[var(--dim)]">
                          {current.pos}
                        </p>
                        {/* Fixed-height hint slot: showing the hint
                            never pushes the input line down. */}
                        <p
                          role="status"
                          className="jp-serif mt-4 h-7 text-lg leading-7 text-[var(--tile-amber-text)]"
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
                            className={`jp-serif w-full rounded-none border-0 border-b-2 bg-transparent px-2 py-2 text-center text-[28px] leading-tight outline-none transition-colors placeholder:text-[17px] placeholder:text-[var(--faint)] ${
                              inputWrong
                                ? "border-[#e5484d] text-[#e5484d]"
                                : "border-[var(--border)] text-[var(--text)] focus:border-[#3d5afe]"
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
                            className="flex h-10 shrink-0 items-center gap-1 rounded-full bg-[var(--surface-2)] px-4 text-sm font-medium text-[var(--dim)] disabled:opacity-40"
                          >
                            <Lightbulb size={16} aria-hidden="true" />
                            {t.hint}
                          </button>
                          <button
                            type="button"
                            tabIndex={revealedOutcome ? -1 : 0}
                            aria-label={t.skipAria}
                            onClick={skip}
                            className="flex h-10 shrink-0 items-center gap-1 rounded-full bg-[var(--surface-2)] px-4 text-sm font-medium text-[var(--dim)]"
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
                  {/* Card thickness edges, visible only mid-flip. */}
                  <div aria-hidden="true" className="card-edge card-edge-left" />
                  <div aria-hidden="true" className="card-edge card-edge-right" />
                  {/* Back: the 解析 page, laid out like the flashcard
                      back — kanji, pronunciation on its own line,
                      音调/词性 below it, meaning, then the example. */}
                  <section
                    aria-hidden={revealedOutcome == null}
                    className={`card-face card-face-back absolute inset-0 overflow-y-auto rounded-[32px] bg-[var(--surface)] ${revealedOutcome ? "" : "card-face-off pointer-events-none"}`}
                  >
                    <div className="absolute inset-x-0 top-0 flex items-start justify-between px-5 pt-5">
                      <span className="flex h-10 w-10" aria-hidden="true" />
                      <span className="mt-1 rounded-full bg-[var(--chip)] px-3.5 py-1 text-sm font-medium text-[var(--text-2)]">
                        {chipLabel}
                      </span>
                      <button
                        type="button"
                        aria-label={t.speakAria(current.reading)}
                        tabIndex={revealedOutcome ? 0 : -1}
                        onClick={() => playWordAudio(current)}
                        className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
                      >
                        <Volume2 size={24} aria-hidden="true" />
                      </button>
                    </div>
                    <div className="flex min-h-full flex-col px-7 pb-6 pt-14">
                      <div className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center py-2 text-center">
                        <p
                          role="status"
                          className={`flex items-center gap-1.5 rounded-full px-3.5 py-1 text-[15px] font-bold ${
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
                          className="jp-serif mt-4 whitespace-nowrap leading-tight text-[var(--text)]"
                          style={{
                            fontSize:
                              current.headword.length > 5
                                ? 30
                                : current.headword.length > 4
                                  ? 34
                                  : current.headword.length > 3
                                    ? 40
                                    : 46,
                          }}
                        >
                          {current.headword}
                        </p>
                        <p className="mt-2.5 text-[17px] font-medium leading-snug tracking-wide text-[var(--text-2)]">
                          {current.reading}
                          {direction === "ja" && (
                            <span className="ml-2.5 text-[15px] font-normal text-[var(--dim)]">
                              {current.romanization}
                            </span>
                          )}
                        </p>
                        {(current.accent || current.pos) && (
                          <p className="mt-1.5 text-[13px] leading-snug tracking-wide text-[var(--dim)]">
                            {current.accent && <span>{t.accent} {current.accent}</span>}
                            {current.accent && current.pos && <span> · </span>}
                            {current.pos && <span>{current.pos}</span>}
                          </p>
                        )}
                        <p className="mt-3.5 text-lg font-medium leading-relaxed text-[var(--text)]">
                          {current.meaning}
                        </p>
                        {revealedOutcome === "skipped" && input.trim() && (
                          <p className="mt-2 text-sm text-[var(--dim)]">
                            {t.youWrote}<span className="jp-serif">{input.trim()}</span>
                          </p>
                        )}
                        {current.example && (
                        <div className="mt-5 w-full border-t border-[var(--border)] pt-4">
                          <div className="flex items-center justify-center gap-1">
                            <span className="text-xs font-medium tracking-[0.2em] text-[var(--faint)]">
                              {t.example}
                            </span>
                            <button
                              type="button"
                              tabIndex={revealedOutcome ? 0 : -1}
                              aria-label={t.speakExample}
                              onClick={() => playExampleAudio(current)}
                              className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-2)]"
                            >
                              <Volume2 size={18} aria-hidden="true" />
                            </button>
                          </div>
                          <p className="jp-serif mt-2 text-center text-[15px] leading-[1.75] text-[var(--text-2)]">
                            {current.example}
                          </p>
                          <p className="mt-1.5 text-center text-sm leading-relaxed text-[var(--dim)]">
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
                      <p className="pt-1 text-center text-[11px] text-[var(--faint)]">
                        No.{current.id}
                      </p>
                    </div>
                  </section>
                </div>
              </div>

              {/* Footer keeps the same height in every state, so
                  flipping never moves the card. 提示 / 跳过 live on
                  the card front below the typing line, not down here. */}
              <div className="shrink-0 pt-4">
                {revealedOutcome ? (
                  <button
                    type="submit"
                    aria-label={t.next}
                    className="h-14 w-full rounded-full bg-[#3d5afe] text-lg font-semibold text-white"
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

function CountdownRing({ remainingMs, totalMs, t }: { remainingMs: number; totalMs: number; t: Strings }) {
  const fraction = totalMs > 0 ? Math.max(0, Math.min(1, remainingMs / totalMs)) : 0;
  const r = 13;
  const circumference = 2 * Math.PI * r;
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return (
    <span
      className="relative flex h-9 w-9 items-center justify-center"
      role="timer"
      aria-label={t.countdownRingAria(seconds)}
    >
      <svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true" className="-rotate-90">
        <circle cx="18" cy="18" r={r} fill="none" style={{ stroke: "var(--chip)" }} strokeWidth="3" />
        <circle
          cx="18"
          cy="18"
          r={r}
          fill="none"
          stroke="#3d5afe"
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - fraction)}
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-[13px] font-semibold tabular-nums text-[var(--text)]">
        {seconds}
      </span>
    </span>
  );
}

function gradeSegments(t: Strings): {
  grade: Grade;
  label: string;
  hint: string;
  aria: string;
  // Colour appears only while pressed: pale tint, coloured label and a
  // bold 3px coloured outline (inset shadow, so layout never shifts).
  pressedClass: string;
}[] {
  return [
    {
      grade: "unknown",
      label: t.gradeUnknown,
      hint: t.gradeUnknownHint,
      aria: t.gradeUnknownAria,
      pressedClass:
        "bg-[var(--grade-unknown-bg)] font-bold text-[var(--grade-unknown-text)] shadow-[inset_0_0_0_3px_var(--grade-unknown-ring)]",
    },
    {
      grade: "fuzzy",
      label: t.gradeFuzzy,
      hint: t.gradeFuzzyHint,
      aria: t.gradeFuzzyAria,
      pressedClass:
        "bg-[var(--grade-fuzzy-bg)] font-bold text-[var(--grade-fuzzy-text)] shadow-[inset_0_0_0_3px_var(--grade-fuzzy-ring)]",
    },
    {
      grade: "known",
      label: t.gradeKnown,
      hint: t.gradeKnownHint,
      aria: t.gradeKnownAria,
      pressedClass:
        "bg-[var(--grade-known-bg)] font-bold text-[var(--grade-known-text)] shadow-[inset_0_0_0_3px_var(--grade-known-ring)]",
    },
    {
      grade: "mastered",
      label: t.gradeMastered,
      hint: t.gradeMasteredHint,
      aria: t.gradeMasteredAria,
      pressedClass:
        "bg-[var(--grade-mastered-bg)] font-bold text-[var(--grade-mastered-text)] shadow-[inset_0_0_0_3px_var(--grade-mastered-ring)]",
    },
  ];
}

/*
 * Card top row, rendered inside each flipping face — the single
 * 新词/复习 · N3 频率 chip in the centre, shuffle and speaker icons in
 * the corners — so it rotates with the card instead of floating static
 * above it. Each face carries its own copy; the face turned away is
 * visibility:hidden from the flip's midpoint (see .card-face in
 * theme.css), so its chip and icons can never bleed through mirrored
 * or overlap the visible face's. Taps on the icons stop propagation
 * so they never trigger a flip or a drag; the hidden face's icons
 * leave the tab order.
 */
function CardTopRow({
  chipLabel,
  kana,
  t,
  active,
  shuffleDisabled,
  onShuffle,
  onSpeak,
  showSpeaker = true,
}: {
  chipLabel: string;
  kana: string;
  t: Strings;
  active: boolean;
  shuffleDisabled: boolean;
  onShuffle: () => void;
  onSpeak: () => void;
  /** Card-front display setting; the back always shows the speaker. */
  showSpeaker?: boolean;
}) {
  return (
    <div className="absolute inset-x-0 top-0 flex items-start justify-between px-5 pt-5">
      <button
        type="button"
        onClick={onShuffle}
        disabled={shuffleDisabled}
        tabIndex={active ? 0 : -1}
        aria-label={t.shuffleAria}
        onPointerDown={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
        className="flex h-10 w-10 items-center justify-center text-[var(--dim)] disabled:opacity-30"
      >
        <Shuffle size={20} aria-hidden="true" />
      </button>
      <span className="mt-1 rounded-full bg-[var(--chip)] px-3.5 py-1 text-sm font-medium text-[var(--text-2)]">
        {chipLabel}
      </span>
      {showSpeaker ? (
        <button
          type="button"
          aria-label={t.speakAria(kana)}
          tabIndex={active ? 0 : -1}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onSpeak();
          }}
          className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
        >
          <Volume2 size={24} aria-hidden="true" />
        </button>
      ) : (
        // Spacer keeps the chip centred when the front speaker is off.
        <span aria-hidden="true" className="h-10 w-10" />
      )}
    </div>
  );
}

/*
 * Completion medal: a gold medallion with a star and blue ribbons,
 * drawn as SVG (no emoji), following the user's reference photo.
 */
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
      <path d="M36 62 L22 104 L38 94 L48 108 L54 70 Z" fill="#3d5afe" />
      <path d="M68 62 L82 104 L66 94 L56 108 L50 70 Z" fill="#2f47d6" />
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
  onThemeChange: (t: Appearance | null) => void;
  onLanguageChange: (l: UiLanguage | null) => void;
}) {
  const queryClient = useQueryClient();
  const direction = bookDirection(data.settings.currentBook);
  const metaTitle = partitionTitle(t, partition);
  // Start-of-study sheet first (今日学习计划）; tapping 开始 enters the deck.
  const [started, setStarted] = useState(autoStart);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Replacement words drawn mid-session (skipped already-known words) are
  // not in the overview snapshot yet; keep them alongside it.
  const [extraWords, setExtraWords] = useState<Map<number, Word>>(new Map());
  const allWords = useMemo(() => {
    const map = new Map<number, Word>();
    for (const list of Object.values(data.partitions)) for (const w of list) map.set(w.id, w);
    for (const w of extraWords.values()) map.set(w.id, w);
    return map;
  }, [data, extraWords]);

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
  // The grade segment currently lit up: set on tap (colour fills briefly
  // before advancing) and on swipe (corresponding segment flashes).
  const [pressedGrade, setPressedGrade] = useState<Grade | null>(null);
  const countedRef = useRef<Set<number>>(new Set());
  const noteTimer = useRef<number | null>(null);
  const gradeTimer = useRef<number | null>(null);
  const [revealed, setRevealed] = useState(false);
  // True while resetting to a new card's front, so the flip back is
  // instant instead of animating in reverse.
  const [flipInstant, setFlipInstant] = useState(true);
  // True while the 0.7s flip animation runs. The card's shadow is
  // removed for exactly this window (see .study-card.flipping in
  // theme.css): mid-flip each face's shadow rotates with it and shows
  // edge-on as two lines either side of the card. At rest the soft
  // shadow stays, lifting the card off the page.
  const [flipping, setFlipping] = useState(false);
  const prevRevealedRef = useRef(false);
  const flipTimer = useRef<number | null>(null);
  const autoplayedRef = useRef<number | null>(null);
  const revealMs = data.settings.countdownSeconds * 1000;
  const [remainingMs, setRemainingMs] = useState(revealMs);
  const [dragX, setDragX] = useState<number | null>(null);
  const [exitX, setExitX] = useState<number | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const busyRef = useRef(false);
  const seenRef = useRef<Set<number>>(new Set());

  const currentId = queue[0];
  const current = currentId != null ? allWords.get(currentId) : undefined;

  // Card-front display choices for this direction (settings checkboxes).
  // The primary text stays large and centred; when it is hidden the
  // secondary text is promoted to the large line, and the small line
  // only shows when both text elements are on. Back is unaffected.
  const cardFront = normalizeCardFront(data.settings.cardFront);
  const frontPronunciation = cardFront[direction].pronunciation;
  const showFrontMain = direction === "zh" ? cardFront.zh.hanzi : cardFront.ja.kana;
  const showFrontSub = direction === "zh" ? cardFront.zh.pinyin : cardFront.ja.romaji;
  const frontPrimary = !current
    ? ""
    : direction === "zh"
      ? showFrontMain
        ? current.headword
        : current.reading
      : showFrontMain
        ? current.reading
        : current.romanization;
  const frontSecondary =
    current && showFrontMain && showFrontSub
      ? direction === "zh"
        ? current.reading
        : current.romanization
      : null;

  // Before 开始， keep the sheet's counts in sync with the latest overview
  // (e.g. after raising the daily goal in settings from the sheet).
  useEffect(() => {
    if (started) return;
    setQueue(deckFor(data, partition).map((w) => w.id));
    setQuotaCount(data.today.newLearned);
  }, [data, partition, started]);

  // Preload only this session's word recordings in the background.
  const initialQueue = useRef(queue).current;
  useEffect(() => {
    preloadWordAudio(initialQueue.map((id) => allWords.get(id)));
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
        if (result.replacement) {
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

  // Reveal countdown per the saved setting (default 5 seconds), ticking
  // the ring down. Off (0) means no timer: the card stays on its front
  // until tapped. The countdown runs only after 开始.
  useEffect(() => {
    setFlipInstant(true);
    setRevealed(false);
    setRemainingMs(revealMs);
    const raf = window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => setFlipInstant(false)),
    );
    if (!started || currentId == null || revealMs <= 0) {
      return () => window.cancelAnimationFrame(raf);
    }
    const startedAt = Date.now();
    const tick = window.setInterval(() => {
      const left = revealMs - (Date.now() - startedAt);
      if (left <= 0) {
        setRemainingMs(0);
        setRevealed(true);
        window.clearInterval(tick);
      } else {
        setRemainingMs(left);
      }
    }, 50);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearInterval(tick);
    };
  }, [started, currentId, revealMs]);

  useEffect(
    () => () => {
      if (gradeTimer.current) window.clearTimeout(gradeTimer.current);
      if (noteTimer.current) window.clearTimeout(noteTimer.current);
      if (flipTimer.current) window.clearTimeout(flipTimer.current);
    },
    [],
  );

  // A revealed change that is not an instant reset starts the flip
  // animation: hide the card shadow until it settles (0.7s, matching
  // .card-flip), then let it fade back in. Instant resets (next card,
  // shuffle) and reduced motion have no flip, so the shadow simply
  // stays. Grading mid-flip lands here via the instant reset, which
  // also clears any pending flip window.
  useEffect(() => {
    if (prevRevealedRef.current === revealed) return;
    prevRevealedRef.current = revealed;
    if (flipInstant) {
      setFlipping(false);
      return;
    }
    setFlipping(true);
    if (flipTimer.current) window.clearTimeout(flipTimer.current);
    flipTimer.current = window.setTimeout(() => setFlipping(false), 700);
  }, [revealed, flipInstant]);

  // Tapping the front reveals immediately and stops the countdown
  // display; tapping the back flips back to the front (the countdown
  // does not restart — tap again or grade to move on).
  const revealNow = useCallback(() => {
    setRevealed(true);
    setRemainingMs(0);
  }, []);

  // After the flip completes, auto-play the word's original recording
  // (never the example sentence), falling back to Japanese TTS inside
  // playWordAudio. If the browser blocks autoplay after a
  // countdown-triggered flip, it fails silently and the speaker button
  // still replays manually.
  useEffect(() => {
    if (!revealed) {
      autoplayedRef.current = null;
      return;
    }
    if (!current || autoplayedRef.current === current.id) return;
    const word = current;
    const timer = window.setTimeout(() => {
      autoplayedRef.current = word.id;
      playWordAudio(word);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [revealed, current]);

  const doGrade = useCallback(
    (g: Grade) => {
      if (currentId == null || busyRef.current) return;
      busyRef.current = true;
      setPressedGrade(g);
      const w = window.innerWidth;
      setExitX(g === "unknown" ? -w : w);
      const firstToday = !seenRef.current.has(currentId);
      seenRef.current.add(currentId);
      if (partition === "new" && !countedRef.current.has(currentId)) {
        if (g === "mastered") {
          // Already known: does not advance today's quota; the server
          // draws a replacement, appended to this session on response.
          if (quotaCount < data.today.goal) setPendingReplacement((n) => n + 1);
        } else {
          countedRef.current.add(currentId);
          setQuotaCount((n) => Math.min(data.today.goal, n + 1));
        }
      }
      grade.mutate({ wordId: currentId, grade: g, firstToday });
      window.setTimeout(() => {
        setQueue((q) => {
          const [head, ...rest] = q;
          if (head == null) return q;
          if (g === "unknown") {
            const at = Math.min(3, rest.length);
            return [...rest.slice(0, at), head, ...rest.slice(at)];
          }
          return rest;
        });
        if (g !== "unknown") setDoneCount((c) => c + 1);
        setSessionGrades((s) => ({ ...s, [g]: s[g] + 1 }));
        setDragX(null);
        setExitX(null);
        setPressedGrade(null);
        busyRef.current = false;
      }, 260);
    },
    [currentId, grade, partition, quotaCount, data.today.goal],
  );

  // Tapping a grade segment plays its tone, vibrates and outlines it
  // in colour first, then advances.
  const handleGradeTap = useCallback(
    (g: Grade) => {
      if (currentId == null || busyRef.current || pressedGrade != null) return;
      playGradeSound(g);
      vibrateForGrade(g);
      setPressedGrade(g);
      gradeTimer.current = window.setTimeout(() => doGrade(g), 380);
    },
    [currentId, pressedGrade, doGrade],
  );

  const shuffle = useCallback(() => {
    if (busyRef.current || pressedGrade != null) return;
    setQueue((q) => {
      if (q.length < 2) return q;
      const shuffled = [...q];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const a = shuffled[i];
        const b = shuffled[j];
        if (a != null && b != null) {
          shuffled[i] = b;
          shuffled[j] = a;
        }
      }
      // Make sure the visible card actually changes.
      if (shuffled[0] === q[0]) {
        const first = shuffled[0];
        const second = shuffled[1];
        if (first != null && second != null) {
          shuffled[0] = second;
          shuffled[1] = first;
        }
      }
      return shuffled;
    });
  }, [pressedGrade]);

  const dragGrade: Grade | null = dragX == null || Math.abs(dragX) < 36 ? null : dragX > 0 ? "known" : "unknown";
  const litGrade = pressedGrade ?? dragGrade;

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (busyRef.current || pressedGrade != null) return;
    dragStart.current = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart.current || busyRef.current) return;
    setDragX(e.clientX - dragStart.current.x);
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart.current) return;
    const dx = e.clientX - dragStart.current.x;
    const dy = e.clientY - dragStart.current.y;
    dragStart.current = null;
    if (Math.abs(dx) >= 72 && Math.abs(dx) > Math.abs(dy)) {
      const g = dx > 0 ? "known" : "unknown";
      playGradeSound(g);
      vibrateForGrade(g);
      doGrade(g);
    } else {
      setDragX(null);
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) {
        if (revealed) setRevealed(false);
        else revealNow();
      }
    }
  };

  const finished = currentId == null && pendingReplacement === 0;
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
  const cardX = exitX ?? dragX ?? 0;
  const isNewDeck = partition === "new";
  // Header counts cards completed in this session; replacement words drawn
  // for skipped already-known words extend the total as they arrive.
  const sessionTotal = doneCount + queue.length + pendingReplacement;
  const progressPct = sessionTotal ? (doneCount / sessionTotal) * 100 : 0;
  const reviewCount = isNewDeck ? 0 : queue.length;
  const newCount = isNewDeck ? queue.length : 0;
  const chipLabel = current
    ? `${current.state === "new" ? t.newWord : t.reviewWord}${current.freq ? ` · ${current.book} ${current.freq}` : direction === "zh" ? ` · ${bookExam(current.book)} ${bookLevel(current.book)}` : ""}`
    : isNewDeck
      ? t.newWord
      : t.reviewWord;

  const header = (
    <header className="px-5 pb-1 pt-safe">
      <div className="relative flex items-center justify-between pt-2">
        <button
          type="button"
          onClick={onExit}
          aria-label={t.endSession}
          className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
        >
          <X size={26} strokeWidth={2.2} />
        </button>
        <p
          className="text-[19px] font-bold tabular-nums tracking-wide text-[var(--text)]"
          aria-label={t.completedAria(doneCount, sessionTotal)}
        >
          {doneCount} / {sessionTotal}
        </p>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          aria-label={t.openSettings}
          className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
        >
          <Settings size={24} aria-hidden="true" />
        </button>
      </div>
      <div className="mt-3 h-2.5 overflow-hidden rounded-full bg-[var(--surface-2)]">
        <div
          className="h-full rounded-full bg-[#3d5afe] transition-all duration-300"
          style={{ width: `${Math.min(100, progressPct)}%` }}
        />
      </div>
    </header>
  );

  return (
    <div className="relative bg-[var(--bg)] text-[var(--text)]">
      <OneScreen>
        {!started ? (
          <>
            <header className="bg-[var(--backdrop)] px-5 pb-1 pt-safe">
              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={onExit}
                  aria-label={t.closeHome}
                  className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
                >
                  <X size={26} strokeWidth={2.2} />
                </button>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  aria-label={t.openSettings}
                  className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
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
                  <h2 className="mt-5 text-[26px] font-bold leading-tight text-[var(--text)]">{t.todayPlan}</h2>
                  <p className="mt-1.5 text-sm text-[var(--dim)]">
                    {metaTitle}
                    {isNewDeck ? t.planSubNew(quotaCount, data.today.goal) : t.planSubDue}
                  </p>
                  <div className="mt-5 grid grid-cols-2 gap-3.5">
                    <div className="rounded-[24px] bg-[var(--tile-mint)] px-4 py-6 text-center">
                      <p className="text-[17px] font-semibold text-[var(--tile-mint-text)]">{t.dueReview}</p>
                      <p className="mt-2 text-5xl font-bold tabular-nums text-[var(--tile-mint-text)]">{reviewCount}</p>
                    </div>
                    <div className="rounded-[24px] bg-[var(--tile-lav)] px-4 py-6 text-center">
                      <p className="text-[17px] font-semibold text-[var(--tile-lav-text)]">{t.newWord}</p>
                      <p className="mt-2 text-5xl font-bold tabular-nums text-[var(--tile-lav-text)]">{newCount}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStarted(true)}
                    disabled={queue.length === 0}
                    aria-label={t.startPlanAria(metaTitle)}
                    className="mb-7 mt-6 h-14 w-full rounded-full bg-[#3d5afe] text-lg font-semibold text-white transition-opacity disabled:opacity-40"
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
            {!finished && header}
            <OneScreen.Fill>
              {!current && pendingReplacement > 0 ? (
                <div className="flex h-full flex-col items-center justify-center px-8 text-center">
                  <p className="text-lg font-medium text-[var(--dim)]">{t.drawingReplacement}</p>
                </div>
              ) : finished || !current ? (
                /* Completion page, after the user's reference photo but
                   simpler: medal, 完成， one row of this group's stats,
                   and 结束学习 / 继续学习 at the bottom. No emoji and
                   no self-test picker. */
                <section
                  aria-label={t.groupDoneAria}
                  className="mx-auto flex h-full w-full max-w-md flex-col px-6 pb-safe pt-safe text-center"
                >
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center py-6">
                    <CompletionMedal />
                    <h2 className="mt-5 text-[28px] font-bold leading-tight tracking-wide text-[var(--text)]">
                      {t.complete}
                    </h2>
                    <dl
                      aria-label={t.groupStatsAria(memoryCount, promotedCount, masteredCount)}
                      className="mt-12 grid w-full grid-cols-3 divide-x divide-[var(--border)]"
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
                  {(!canContinue || continueUnavailable) && (
                    <p role="status" className="pb-3 text-sm text-[var(--dim)]">
                      {t.noNextGroup}
                    </p>
                  )}
                  <div className="flex shrink-0 flex-col gap-3 pb-6">
                    <button
                      type="button"
                      onClick={onExit}
                      aria-label={t.endStudyAria}
                      className="h-14 w-full rounded-full bg-[var(--surface)] text-lg font-semibold text-[var(--text-2)] shadow-[var(--panel-shadow)]"
                    >
                      {t.endStudy}
                    </button>
                    <button
                      type="button"
                      onClick={handleContinue}
                      disabled={!canContinue || continuing || continueUnavailable}
                      aria-label={
                        !canContinue || continueUnavailable ? t.continueNoneAria : t.continueAria
                      }
                      className="h-14 w-full rounded-full bg-[#3d5afe] text-lg font-semibold text-white transition-opacity disabled:opacity-40"
                    >
                      {t.continueStudy}
                    </button>
                  </div>
                </section>
              ) : (
                <div className="h-full px-5 py-4 min-[900px]:mx-auto min-[900px]:w-full min-[900px]:max-w-[760px]">
                  <div
                    className={`study-card relative h-full ${revealed ? "flipped" : ""} ${flipping ? "flipping" : ""}`}
                    style={{
                      transform: `translateX(${cardX}px) rotate(${cardX / 28}deg)`,
                      transition: dragX != null && exitX == null ? "none" : "transform 0.26s ease-out",
                    }}
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={() => {
                      dragStart.current = null;
                      setDragX(null);
                    }}
                    role="button"
                    aria-label={revealed ? t.cardBackAria(current.headword, current.meaning) : t.cardFrontAria(direction === "zh" ? current.headword : current.reading)}
                  >
                    {dragGrade === "known" && (
                      <span className="absolute right-5 top-20 z-20 rotate-[-8deg] rounded-lg border-[3px] border-[#22a355] px-3 py-1 text-lg font-extrabold tracking-wide text-[#22a355]">
                        KNOW IT
                      </span>
                    )}
                    {dragGrade === "unknown" && (
                      <span className="absolute left-5 top-20 z-20 rotate-[8deg] rounded-lg border-[3px] border-[#e5484d] px-3 py-1 text-lg font-extrabold tracking-wide text-[#e5484d]">
                        AGAIN
                      </span>
                    )}
                    <div className={`card-flip ${flipInstant ? "card-flip-instant" : ""}`}>
                      <div
                        aria-hidden={revealed}
                        className={`card-face card-face-front absolute inset-0 rounded-[32px] bg-[var(--surface)] ${revealed ? "card-face-off pointer-events-none" : ""}`}
                      >
                        <CardTopRow
                          chipLabel={chipLabel}
                          kana={current.reading}
                          t={t}
                          active={!revealed}
                          shuffleDisabled={queue.length < 2}
                          onShuffle={shuffle}
                          showSpeaker={frontPronunciation}
                          onSpeak={() => {
                            autoplayedRef.current = current.id;
                            playWordAudio(current);
                          }}
                        />
                        <div className="flex h-full flex-col px-6 pb-6 pt-16">
                        <div className="flex flex-1 flex-col items-center justify-center pt-10">
                          <p
                            className="jp-serif whitespace-nowrap text-center leading-tight tracking-[0.04em] text-[var(--text)]"
                            style={{
                              fontSize:
                                frontPrimary.length > 5
                                  ? 42
                                  : frontPrimary.length > 4
                                    ? 50
                                    : frontPrimary.length > 3
                                      ? 60
                                      : 72,
                            }}
                          >
                            {direction === "zh" && showFrontMain ? (
                              <ToneHanzi word={current} coloured={data.settings.toneColours} />
                            ) : (
                              frontPrimary
                            )}
                          </p>
                          {frontSecondary && (
                            <p className="mt-5 text-xl text-[var(--dim)]">{frontSecondary}</p>
                          )}
                        </div>
                        <div className="relative flex items-center justify-center">
                          <p className="flex items-center gap-1.5 text-sm text-[var(--faint)]">
                            <Hand size={16} aria-hidden="true" />
                            {t.tapFlip}
                          </p>
                          {revealMs > 0 && (
                            <span className="absolute bottom-0 right-0">
                              <CountdownRing remainingMs={remainingMs} totalMs={revealMs} t={t} />
                            </span>
                          )}
                        </div>
                        </div>
                      </div>
                      {/* Card thickness: edge strips joining the two
                          faces, visible edge-on mid-flip so the card
                          never disappears while it turns over. */}
                      <div aria-hidden="true" className="card-edge card-edge-left" />
                      <div aria-hidden="true" className="card-edge card-edge-right" />
                      <div
                        aria-hidden={!revealed}
                        className={`card-face card-face-back absolute inset-0 rounded-[32px] bg-[var(--surface)] ${revealed ? "" : "card-face-off pointer-events-none"}`}
                      >
                        <CardTopRow
                          chipLabel={chipLabel}
                          kana={current.reading}
                          t={t}
                          active={revealed}
                          shuffleDisabled={queue.length < 2}
                          onShuffle={shuffle}
                          onSpeak={() => {
                            autoplayedRef.current = current.id;
                            playWordAudio(current);
                          }}
                        />
                        {/* Explanation at reading size, not display size,
                            with room around it; very long entries scroll
                            inside the card instead of cramming it. */}
                        <div className="flex h-full flex-col overflow-y-auto px-7 pb-6 pt-14">
                        <div className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center py-2 text-center">
                          <p
                            className="jp-serif whitespace-nowrap leading-tight text-[var(--text)]"
                            style={{
                              fontSize: current.headword.length > 5 ? 30 : current.headword.length > 4 ? 34 : current.headword.length > 3 ? 40 : 46,
                            }}
                          >
                            <ToneHanzi word={current} coloured={data.settings.toneColours} />
                          </p>
                          {/* Pronunciation gets its own line — kana and
                              romaji, a touch smaller than the kanji — and
                              the pitch accent / part of speech （音调 and
                              自动词・他动词 etc.) sit on the next line in
                              smaller muted text, so the back reads in
                              clear layers instead of one crowded line.
                              The top chip already carries 新词/复习 and
                              the frequency, so no second tag row here. */}
                          <p className="mt-2.5 text-[17px] font-medium leading-snug tracking-wide text-[var(--text-2)]">
                            {current.reading}
                            {direction === "ja" && (
                              <span className="ml-2.5 text-[15px] font-normal text-[var(--dim)]">
                                {current.romanization}
                              </span>
                            )}
                          </p>
                          {(current.accent || current.pos) && (
                            <p className="mt-1.5 text-[13px] leading-snug tracking-wide text-[var(--dim)]">
                              {current.accent && <span>{t.accent} {current.accent}</span>}
                              {current.accent && current.pos && <span> · </span>}
                              {current.pos && <span>{current.pos}</span>}
                            </p>
                          )}
                          <p className="mt-3.5 text-lg font-medium leading-relaxed text-[var(--text)]">
                            {current.meaning}
                          </p>
                          {/* Example block: one centred column — label with
                              its speaker, the sentence, then the translation
                              directly beneath — so nothing pushes the text
                              off-centre and long examples wrap centred. */}
                          {current.example && (
                        <div className="mt-5 w-full border-t border-[var(--border)] pt-4">
                            <div className="flex items-center justify-center gap-1">
                              <span className="text-xs font-medium tracking-[0.2em] text-[var(--faint)]">
                                {t.example}
                              </span>
                              <button
                                type="button"
                                tabIndex={revealed ? 0 : -1}
                                aria-label={t.speakExample}
                                onPointerDown={(e) => e.stopPropagation()}
                                onPointerUp={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  playExampleAudio(current);
                                }}
                                className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-2)]"
                              >
                                <Volume2 size={18} aria-hidden="true" />
                              </button>
                            </div>
                            <p className="jp-serif mt-2 text-center text-[15px] leading-[1.75] text-[var(--text-2)]">
                              {current.example}
                            </p>
                            <p className="mt-1.5 text-center text-sm leading-relaxed text-[var(--dim)]">
                              {current.exampleMeaning}
                            </p>
                          </div>
                          )}
                        </div>
                          <p className="pt-3 text-center text-[11px] text-[var(--faint)]">No.{current.id}</p>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </OneScreen.Fill>

            {started && !finished && current && revealed && (
              <footer className="px-5 pb-safe min-[900px]:mx-auto min-[900px]:w-full min-[900px]:max-w-[760px]">
                {/* Generous space below the hints so the grading bar
                    never sits cramped against the bottom edge. */}
                <div className="pb-7 pt-1">
                  {/* Reference-photo grading bar: one unified light-grey
                      pill with no border and no tinted segments; labels
                      are muted grey-navy. Only the pressed segment gets
                      colour — tint, coloured label, bold outline. The
                      2px gaps show the pale page as hairline dividers. */}
                  <div role="group" aria-label={t.gradeGroupAria} className="grid grid-cols-4 gap-[2px]">
                    {gradeSegments(t).map((seg, i) => {
                      const lit = litGrade === seg.grade;
                      const radius =
                        i === 0
                          ? "rounded-l-full"
                          : i === 3
                            ? "rounded-r-full"
                            : "rounded-[3px]";
                      return (
                        <button
                          key={seg.grade}
                          type="button"
                          onClick={() => handleGradeTap(seg.grade)}
                          disabled={pressedGrade != null}
                          aria-label={seg.aria}
                          aria-pressed={lit}
                          className={`py-4 text-[16px] font-semibold leading-tight transition-all duration-150 ${radius} ${
                            lit
                              ? seg.pressedClass
                              : "bg-[var(--grade-bar-bg)] text-[var(--grade-label)]"
                          }`}
                        >
                          {seg.label}
                        </button>
                      );
                    })}
                  </div>
                  <div className="grid grid-cols-4 pt-2 text-center text-[13px] font-medium text-[var(--grade-label)]">
                    {gradeSegments(t).map((seg) => (
                      <span key={seg.grade}>{seg.hint}</span>
                    ))}
                  </div>
                </div>
              </footer>
            )}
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
        <SettingsPanel data={data} today={today} t={t} lang={lang} onClose={() => setSettingsOpen(false)} onThemeChange={onThemeChange} onLanguageChange={onLanguageChange} />
      )}
    </div>
  );
}
