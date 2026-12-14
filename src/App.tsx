import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { OneScreen } from "./onescreen";
import {
  ArrowLeftRight,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Dumbbell,
  Hand,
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
import { api, type ApiResponse } from "./api";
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

const PARTITION_META: Record<PartitionKey, { title: string }> = {
  new: { title: "单词初记" },
  learning: { title: "强化复习" },
  // Words on the longer part of the memory curve. No home button opens
  // this deck directly any more — 已学词 lists everything studied
  // instead — but 开始背词 still falls back to these cards once today's
  // new and trouble words are done.
  review: { title: "记忆回顾" },
};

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

function speakJapanese(text: string) {
  try {
    const synth = window.speechSynthesis;
    if (!synth) return;
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "ja-JP";
    utter.rate = 0.85;
    const voice = synth.getVoices().find((v) => v.lang.toLowerCase().startsWith("ja"));
    if (voice) utter.voice = voice;
    synth.speak(utter);
  } catch {
    // Speech is a nicety; never let it break a study session.
  }
}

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

function loadAudio(file: string): Promise<string | null> {
  const existing = audioObjectUrls.get(file);
  if (existing) return existing;
  const promise = (async (): Promise<string | null> => {
    for (const base of AUDIO_BASES) {
      const url = base + encodeURIComponent(file);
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
  audioObjectUrls.set(file, promise);
  // A failed load may succeed later (e.g. back online); don't cache failure.
  void promise.then((url) => {
    if (!url) audioObjectUrls.delete(file);
  });
  return promise;
}

/** Background-preload a session's audio files, a few at a time. */
function preloadAudio(files: (string | null | undefined)[]) {
  const queue = [...new Set(files.filter((f): f is string => Boolean(f)))].filter(
    (f) => !audioObjectUrls.has(f),
  );
  let index = 0;
  const worker = async () => {
    while (index < queue.length) {
      const file = queue[index];
      index += 1;
      if (file) await loadAudio(file);
    }
  };
  for (let i = 0; i < Math.min(4, queue.length); i++) void worker();
}

async function playRecording(file: string | null, fallbackText: string) {
  if (file) {
    // Prefer the cached blob; if fetching it failed (offline, or the
    // host page blocks the fetch), stream the recording straight from
    // the CDN / GitHub raw as the element's src — media playback is
    // not subject to the fetch CORS/CSP rules that can block loadAudio.
    // Either way it is the deck's original recording, never a
    // substitute voice.
    const blobUrl = await loadAudio(file);
    const candidates = [
      ...(blobUrl ? [blobUrl] : []),
      ...AUDIO_BASES.map((base) => base + encodeURIComponent(file)),
    ];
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
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === "NotAllowedError") {
          // Autoplay policy blocked this attempt (no gesture yet).
          // Stay silent rather than switching to the TTS voice; the
          // speaker button replays the original recording on tap.
          return;
        }
        // Load/playback error on this source: try the next one.
      }
    }
  }
  // Only when no recording source could play at all (e.g. the file is
  // genuinely missing) fall back to Japanese text-to-speech.
  speakJapanese(fallbackText);
}

function playWordAudio(word: Word) {
  void playRecording(word.audioFile, word.kana);
}

function playExampleAudio(word: Word) {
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
function playCorrectSound() {
  playTone(987.77, 0, 0.16);
  playTone(1318.51, 0.11, 0.34);
}

/** One soft tone per flashcard grade, matching its meaning. */
function playGradeSound(grade: Grade) {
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
        正在加载词卡…
      </div>
    );
  }
  if (overview.error || !overview.data) {
    return (
      <div data-theme={theme} className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[var(--bg)] px-6 text-center text-[var(--text)]">
        <p>词卡加载失败，请重试。</p>
        <button
          type="button"
          className="rounded-full bg-[var(--surface)] px-5 py-2"
          onClick={() => overview.refetch()}
        >
          重新加载
        </button>
      </div>
    );
  }

  const data = overview.data;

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
          onExit={() => setView({ kind: "home" })}
          onContinue={() => continueLearning(view.session ?? 0)}
          canContinue={canContinue}
          onThemeChange={setThemeOverride}
        />
      ) : view.kind === "wordList" ? (
        <WordListView
          list={view.list}
          data={data}
          onBack={() => setView({ kind: "home" })}
        />
      ) : view.kind === "spelling" ? (
        <SpellingView data={data} today={today} onExit={() => setView({ kind: "home" })} />
      ) : (
        <HomeView data={data} today={today} auth={auth} onOpen={(v) => setView(v)} onThemeChange={setThemeOverride} />
      )}
    </div>
  );
}

/* ---------------------------------- Home ---------------------------------- */

function HomeView({
  data,
  today,
  auth,
  onOpen,
  onThemeChange,
}: {
  data: Overview;
  today: string;
  auth: AuthState;
  onOpen: (v: View) => void;
  onThemeChange: (t: Appearance | null) => void;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [bookPickerOpen, setBookPickerOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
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
      ? `今日新词 ${newDeck.length} 词 · 今日新学 ${data.today.newLearned}/${data.today.goal}`
      : startPartition === "learning"
        ? "今日新词已学完 · 先复习难记的词"
        : startPartition === "review"
          ? "今日新词已学完 · 回顾已学词"
          : "暂时没有可学的单词";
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
      <OneScreen>
        <main className="mx-auto flex h-full w-full max-w-xl flex-col px-5 pb-safe pt-safe">
          <div className="flex items-center justify-between pt-3">
            <h1 className="text-[22px] font-semibold tracking-wide">Tango</h1>
            <div className="flex items-center gap-2">
              <AccountButton auth={auth} onClick={() => setAccountOpen(true)} />
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                aria-label="打开设置"
                className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--dim)]"
              >
                <Settings size={18} aria-hidden="true" />
              </button>
            </div>
          </div>

          <section
            aria-label="当前词书与今日学习统计"
            className="mt-4 rounded-3xl bg-[var(--surface)] px-4 py-4 shadow-[var(--panel-shadow)]"
          >
            <div className="flex gap-4">
              {/* Book cover for the vocabulary book currently being studied. */}
              <div
                aria-hidden="true"
                className="relative flex w-16 shrink-0 flex-col items-center justify-center self-stretch overflow-hidden rounded-l-md rounded-r-xl bg-[var(--accent)] px-2 py-3 text-center text-[var(--on-accent)]"
              >
                <span className="absolute inset-y-0 left-1.5 w-px bg-white/40" />
                <span className="text-[10px] font-semibold tracking-[0.3em]">JLPT</span>
                <span className="mt-1 text-[28px] font-bold leading-none">{currentBook}</span>
                <span className="mt-1.5 text-[11px] tracking-[0.2em]">单词书</span>
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-lg font-semibold leading-tight">JLPT {currentBook} 单词书</h2>
                  <button
                    type="button"
                    onClick={() => setBookPickerOpen(true)}
                    aria-label="更换词书"
                    className="flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-sm font-medium text-[var(--text-2)]"
                  >
                    <ArrowLeftRight size={15} aria-hidden="true" />
                    换词书
                  </button>
                </div>
                <div className="mt-3 flex items-baseline justify-between gap-2">
                  <p className="text-sm text-[var(--dim)]">
                    已学过{" "}
                    <span className="text-base font-semibold tabular-nums text-[var(--text)]">
                      {wentThrough}
                    </span>{" "}
                    / {data.total} 词
                  </p>
                  <p className="text-sm font-medium tabular-nums text-[var(--accent)]">{bookPct}%</p>
                </div>
                <div
                  role="progressbar"
                  aria-label={`词书进度，已学过 ${wentThrough} / ${data.total} 词`}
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
                <dt className="mt-0.5 text-xs text-[var(--dim)]">今日新学</dt>
              </div>
              <div>
                <dd className="text-[15px] font-semibold tabular-nums">{data.today.reviews}</dd>
                <dt className="mt-0.5 text-xs text-[var(--dim)]">今日记忆</dt>
              </div>
              <div>
                <dd className="text-[15px] font-semibold tabular-nums">
                  {formatDuration(data.today.seconds)}
                </dd>
                <dt className="mt-0.5 text-xs text-[var(--dim)]">今日时长</dt>
              </div>
            </dl>
          </section>

          <OneScreen.Fill>
            <section aria-label="开始学习" className="flex h-full flex-col gap-3 py-4">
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
                  startPartition == null
                    ? "开始背词，暂时没有可学的单词"
                    : `开始背词，${startSubtitle}`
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
                    开始背词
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
                  troubleDeck.length === 0
                    ? "复习，暂无需要复习的词"
                    : `复习不认识和模糊的词，${troubleDeck.length} 词待复习`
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
                  <span className="block text-[22px] font-bold leading-tight tracking-wide">复习</span>
                  <span className="mt-0.5 block text-sm tabular-nums text-[var(--dim)]">
                    {troubleDeck.length === 0
                      ? "暂无需要复习的词"
                      : `不认识和模糊的词 · ${troubleDeck.length} 词待复习`}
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
                      ? "拼写练习，暂时没有可练习的词"
                      : `拼写练习，看中文写日语，共 ${spellingPool.length} 词可选`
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
                  <span className="text-[16px] font-semibold leading-tight tracking-wide">拼写练习</span>
                  <span className="text-[13px] text-[var(--dim)]">看中文写日语</span>
                </button>
                <button
                  type="button"
                  aria-label={`已学词，查看已学的所有单词，共 ${data.learnedCount} 词`}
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
                  <span className="text-[16px] font-semibold leading-tight tracking-wide">已学词</span>
                  <span className="text-sm tabular-nums text-[var(--dim)]">{data.learnedCount} 词</span>
                </button>
                <button
                  type="button"
                  aria-label={`错词本，点过不认识或模糊的词，共 ${mistakesCount} 词，按出错次数排序`}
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
                  <span className="text-[16px] font-semibold leading-tight tracking-wide">错词本</span>
                  <span className="text-sm tabular-nums text-[var(--dim)]">{mistakesCount} 词</span>
                </button>
              </div>
            </section>
          </OneScreen.Fill>
        </main>
      </OneScreen>
      {settingsOpen && (
        <SettingsPanel data={data} today={today} onClose={() => setSettingsOpen(false)} onThemeChange={onThemeChange} />
      )}
      {bookPickerOpen && (
        <BookPicker data={data} today={today} onClose={() => setBookPickerOpen(false)} />
      )}
      {accountOpen && <AccountSheet auth={auth} onClose={() => setAccountOpen(false)} />}
    </div>
  );
}

/* -------------------------------- Account --------------------------------- */
/* Preset avatars: simple white motifs on soft colours, no emoji. */
const AVATAR_PRESETS: { id: string; label: string; bg: string; path: string }[] = [
  { id: "sakura", label: "樱花", bg: "#f2a7bb", path: "M24 8c2.6 3.4 2.6 7.6 0 11-2.6-3.4-2.6-7.6 0-11Zm11.3 5.7c-.5 4.3-3 7.5-7.1 8.7.5-4.3 3-7.5 7.1-8.7ZM12.7 13.7c4.1 1.2 6.6 4.4 7.1 8.7-4.1-1.2-6.6-4.4-7.1-8.7ZM17 34.5c1.8-3.9 5.2-6 9.4-5.9-1.8 3.9-5.2 6-9.4 5.9Zm14 0c-4.2.1-7.6-2-9.4-5.9 4.2-.1 7.6 2 9.4 5.9Z" },
  { id: "wave", label: "海浪", bg: "#5b8def", path: "M6 30c5-6 10-6 15 0s10 6 15 0v6c-5 6-10 6-15 0s-10-6-15 0v-6Zm0-12c5-6 10-6 15 0s10 6 15 0v6c-5 6-10 6-15 0s-10-6-15 0v-6Z" },
  { id: "mountain", label: "山", bg: "#3aa79b", path: "M4 38 19 14l7 10 5-6 13 20H4Zm24.5-16.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z" },
  { id: "sun", label: "太阳", bg: "#f0a13c", path: "M24 14a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0-10 2.5 6h-5L24 4Zm0 40-2.5-6h5L24 44ZM4 24l6-2.5v5L4 24Zm40 0-6 2.5v-5l6 2.5ZM9.9 9.9l5.6 2.8-3.5 3.5L9.9 9.9Zm28.2 28.2-5.6-2.8 3.5-3.5 2.1 6.3Zm0-28.2-2.1 6.3-3.5-3.5 5.6-2.8ZM9.9 38.1l2.1-6.3 3.5 3.5-5.6 2.8Z" },
  { id: "leaf", label: "叶子", bg: "#62b26a", path: "M38 10C24 10 12 20 11 34c-.1 2 1 3 3 3 14-1 24-13 24-27Zm-4.5 4.5C28 24 21 31 14.5 35.5 19 28 26 21 33.5 14.5Z" },
  { id: "moon", label: "月亮", bg: "#5a5fb8", path: "M33 6a18 18 0 1 0 9 27A20 20 0 0 1 33 6Zm7.5 2 1.3 3.2L45 12.5l-3.2 1.3L40.5 17l-1.3-3.2L36 12.5l3.2-1.3L40.5 8Z" },
  { id: "star", label: "星星", bg: "#9a6bd8", path: "m24 5 5.6 12.4L43 19l-10 9 2.8 13.2L24 34.4l-11.8 6.8L15 28 5 19l13.4-1.6L24 5Z" },
  { id: "book", label: "书", bg: "#d8735f", path: "M24 13c-3-2.7-7.5-3.8-14-3.8v27c6.5 0 11 1.1 14 3.8 3-2.7 7.5-3.8 14-3.8v-27c-6.5 0-11 1.1-14 3.8Zm0 4.2v18.4c-2.8-2-6.4-3-10.5-3.2V15.2c4.1.2 7.7 1.2 10.5 3Zm3.5 15.2V17.2c2.8-1.8 6.4-2.8 10.5-3v18.2c-4.1.2-7.7 1.2-10.5 3Z" },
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
function AccountButton({ auth, onClick }: { auth: AuthState; onClick: () => void }) {
  const user = auth.user;
  if (!user) {
    if (auth.status === "checking") {
      // Session lookup / OAuth return still settling: neutral
      // placeholder instead of flashing 登录 at a signed-in user.
      return (
        <span aria-label="正在检查登录状态"
          className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface)]">
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-[var(--dim)] border-t-transparent" />
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label="登录，同步学习进度"
        className="flex h-9 items-center gap-1.5 rounded-full bg-[var(--surface)] px-3.5 text-sm font-medium text-[var(--text-2)]"
      >
        <User size={16} aria-hidden="true" />
        登录
      </button>
    );
  }
  const displayName = auth.profile.nickname || user.name;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`账号 ${displayName}，编辑资料与同步状态`}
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

function AccountSheet({ auth, onClose }: { auth: AuthState; onClose: () => void }) {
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
      setError("登录失败，请重试");
    }
  };

  const syncText =
    auth.status === "syncing"
      ? "同步中…"
      : auth.status === "synced"
        ? "学习进度已同步"
        : auth.status === "error"
          ? "同步失败，进度已保存在本机，稍后自动重试"
          : "";

  return (
    <div
      className="fixed inset-0 z-20 flex items-end justify-center bg-black/60 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="账号"
      onClick={onClose}
    >
      <div
        className="sheet-up w-full max-w-xl rounded-t-3xl bg-[var(--surface)] px-5 pb-safe pt-4 text-[var(--text)] sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">{user ? "账号" : "登录同步"}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭账号"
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
                昵称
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
                  保存
                </button>
              </div>
              {savedNote && <p className="mt-2 text-xs text-[var(--dim)]" role="status">已保存，会同步到你的其他设备。</p>}
            </div>

            <div className="mt-5">
              <p className="text-sm font-medium text-[var(--text-2)]">头像</p>
              <div className="mt-2.5 flex flex-wrap gap-2.5">
                {AVATAR_PRESETS.map((preset) => {
                  const selected = auth.profile.avatar === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-label={`选择${preset.label}头像`}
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
                    aria-label="使用账号头像"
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
                ? " · Google 账号"
                : user.provider === "github"
                  ? " · GitHub 账号"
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
              退出登录
            </button>
            <p className="mt-3 text-center text-xs leading-relaxed text-[var(--dim)]">
              退出后本机进度保留，重新登录同一账号会继续同步。
            </p>
          </div>
        ) : (
          <div className="pb-4 pt-3">
            <p className="text-sm leading-relaxed text-[var(--dim)]">
              登录后，学习进度、设置和每日记录会在手机和网页之间自动同步。首次登录会把本机现有进度导入账号。
            </p>
            <div className="mt-4 space-y-2.5">
              <button
                type="button"
                disabled={!auth.configured || busy !== null}
                onClick={() => void signIn("google")}
                className="flex w-full items-center justify-center gap-2.5 rounded-2xl bg-[var(--surface-2)] px-4 py-3 font-medium text-[var(--text)] transition-opacity disabled:opacity-45"
              >
                <GoogleLogo />
                {busy === "google" ? "正在跳转…" : "Google 登录"}
              </button>
              <button
                type="button"
                disabled={!auth.configured || busy !== null}
                onClick={() => void signIn("github")}
                className="flex w-full items-center justify-center gap-2.5 rounded-2xl bg-[var(--surface-2)] px-4 py-3 font-medium text-[var(--text)] transition-opacity disabled:opacity-45"
              >
                <GitHubLogo />
                {busy === "github" ? "正在跳转…" : "GitHub 登录"}
              </button>
            </div>
            {!auth.configured && (
              <p className="mt-3 text-center text-xs leading-relaxed text-[var(--dim)]">
                同步尚未配置（缺少 Supabase 环境变量），当前进度只保存在本机。
              </p>
            )}
            {(error || auth.authError) && (
              <p role="alert" className="mt-3 text-center text-sm font-medium text-[#e5484d]">
                {error ?? `登录未完成：${auth.authError}`}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

type Book = Overview["books"][number]["book"];

/*
 * 换词书 picker: every JLPT book with its size and how far through it
 * the user is. Tapping another book switches to it (the server imports
 * it on first selection and unlocks today's new words there); each
 * book keeps its own progress, so switching back resumes where it left
 * off. The deck attribution lives here instead of on the dashboard.
 */
function BookPicker({
  data,
  today,
  onClose,
}: {
  data: Overview;
  today: string;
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
    onError: () => setSelectError("换词书失败，请检查网络后重试"),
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

  return (
    <div
      className="fixed inset-0 z-20 flex items-end justify-center bg-black/60 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="选择词书"
      onClick={onClose}
    >
      <div
        className="sheet-up w-full max-w-xl rounded-t-3xl bg-[var(--surface)] px-5 pb-safe pt-4 text-[var(--text)] sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">选择词书</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭选择词书"
            className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--dim)]"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <ul className="mt-4 space-y-2">
          {data.books.map((entry) => {
            const isCurrent = entry.book === currentBook;
            const pct = entry.total ? Math.min(100, (entry.learned / entry.total) * 100) : 0;
            return (
              <li key={entry.book}>
                <button
                  type="button"
                  disabled={select.isPending}
                  aria-pressed={isCurrent}
                  aria-label={
                    isCurrent
                      ? `当前词书 JLPT ${entry.book} 单词书，已学过 ${entry.learned} / ${entry.total} 词`
                      : `换到 JLPT ${entry.book} 单词书，已学过 ${entry.learned} / ${entry.total} 词`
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
                    <span className="text-[8px] font-semibold tracking-[0.25em]">JLPT</span>
                    <span className="text-lg font-bold leading-tight">{entry.book}</span>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="font-semibold">JLPT {entry.book} 单词书</span>
                      <span className="shrink-0 text-sm tabular-nums text-[var(--dim)]">
                        {selecting === entry.book
                          ? "正在打开…"
                          : `${entry.learned} / ${entry.total} 词`}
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

        {selectError && (
          <p role="alert" className="mt-3 text-sm font-medium text-[#e5484d]">
            {selectError}
          </p>
        )}
        <p className="pb-4 pt-4 text-center text-xs leading-relaxed text-[var(--dim)]">
          词库来源{" "}
          <a
            href="https://github.com/5mdld/anki-jlpt-decks"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            egg rolls JLPT 一万词
          </a>{" "}
          (CC BY-NC 4.0)，内容经改编
        </p>
      </div>
    </div>
  );
}

function SettingsPanel({
  data,
  today,
  onClose,
  onThemeChange,
}: {
  data: Overview;
  today: string;
  onClose: () => void;
  onThemeChange: (t: Appearance | null) => void;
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
  const [saveError, setSaveError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async (next: {
      dailyGoal: DailyGoal;
      countdownSeconds: CountdownSeconds;
      appearance: Appearance;
    }) =>
      api.updateSettings({
        today,
        dailyGoal: next.dailyGoal,
        countdownSeconds: next.countdownSeconds,
        appearance: next.appearance,
      }),
    onSuccess: () => setSaveError(null),
    onError: () => {
      setSaveError("设置保存失败，请检查网络后重试");
      setDailyGoal(data.settings.dailyGoal as DailyGoal);
      setCountdownSeconds(data.settings.countdownSeconds as CountdownSeconds);
      setAppearance(data.settings.appearance);
      onThemeChange(null);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["overview", today] }),
  });

  const chooseGoal = (goal: DailyGoal) => {
    if (goal === dailyGoal || save.isPending) return;
    setDailyGoal(goal);
    save.mutate({ dailyGoal: goal, countdownSeconds, appearance });
  };
  const chooseCountdown = (seconds: CountdownSeconds) => {
    if (seconds === countdownSeconds || save.isPending) return;
    setCountdownSeconds(seconds);
    save.mutate({ dailyGoal, countdownSeconds: seconds, appearance });
  };
  const chooseAppearance = (next: Appearance) => {
    if (next === appearance || save.isPending) return;
    setAppearance(next);
    onThemeChange(next);
    save.mutate({ dailyGoal, countdownSeconds, appearance: next });
  };

  const optionClass = (selected: boolean) =>
    `rounded-full px-3.5 py-2 text-sm font-medium tabular-nums transition-colors disabled:opacity-50 ${
      selected ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface-2)] text-[var(--dim)]"
    }`;

  return (
    <div
      className="fixed inset-0 z-20 flex items-end justify-center bg-black/60 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-t-3xl bg-[var(--surface)] px-5 pb-safe pt-4 text-[var(--text)] sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">设置</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置"
            className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--dim)]"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <section aria-label="外观设置" className="mt-5">
          <h3 className="font-medium">外观</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            页面和卡片统一使用浅色或深色背景。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {(
              [
                { value: "light", label: "浅色", aria: "浅色模式" },
                { value: "dark", label: "深色", aria: "深色模式" },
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

        <section aria-label="每日目标设置" className="mt-6">
          <h3 className="font-medium">每日目标</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            每天学的新词数。点「已掌握」跳过的已认识词不计数，会自动补充；调高后今天立刻多解锁，调低不会影响今天已学的词。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {DAILY_GOAL_OPTIONS.map((goal) => (
              <button
                key={goal}
                type="button"
                disabled={save.isPending}
                aria-pressed={goal === dailyGoal}
                aria-label={`每日目标 ${goal} 个新词`}
                onClick={() => chooseGoal(goal)}
                className={optionClass(goal === dailyGoal)}
              >
                {goal} 个
              </button>
            ))}
          </div>
        </section>

        <section aria-label="倒计时设置" className="mt-6 pb-4">
          <h3 className="font-medium">倒计时</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            卡片正面停留多久后自动显示释义。关闭后点按卡片才翻开。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {COUNTDOWN_OPTIONS.map((seconds) => (
              <button
                key={seconds}
                type="button"
                disabled={save.isPending}
                aria-pressed={seconds === countdownSeconds}
                aria-label={seconds === 0 ? "关闭倒计时" : `倒计时 ${seconds} 秒`}
                onClick={() => chooseCountdown(seconds)}
                className={optionClass(seconds === countdownSeconds)}
              >
                {seconds === 0 ? "关闭" : `${seconds} 秒`}
              </button>
            ))}
          </div>
          {saveError && (
            <p role="alert" className="mt-3 text-sm font-medium text-[#e5484d]">
              {saveError}
            </p>
          )}
        </section>
      </div>
    </div>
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
const STUDY_STATUS: Record<
  "learning" | "review" | "mastered",
  { label: string; chipClass: string }
> = {
  learning: {
    label: "复习中",
    chipClass: "bg-[var(--tile-amber)] text-[var(--tile-amber-text)]",
  },
  review: {
    label: "记忆中",
    chipClass: "bg-[var(--tile-lav)] text-[var(--tile-lav-text)]",
  },
  mastered: {
    label: "已掌握",
    chipClass: "bg-[var(--tile-mint)] text-[var(--tile-mint-text)]",
  },
};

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
  onBack,
}: {
  list: "studied" | "mistakes";
  data: Overview;
  onBack: () => void;
}) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StudyStatus | "all">("all");
  const isStudied = list === "studied";
  const title = isStudied ? "已学词" : "错词本";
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
      w.kanji.toLowerCase().includes(needle) ||
      w.kana.toLowerCase().includes(needle) ||
      w.romaji.toLowerCase().includes(needle) ||
      w.meaningZh.toLowerCase().includes(needle)
    );
  });

  const filterOptions: { value: StudyStatus | "all"; label: string; count: number }[] = [
    { value: "all", label: "全部", count: allWords.length },
    { value: "learning", label: STUDY_STATUS.learning.label, count: statusCounts.learning },
    { value: "review", label: STUDY_STATUS.review.label, count: statusCounts.review },
    { value: "mastered", label: STUDY_STATUS.mastered.label, count: statusCounts.mastered },
  ];

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <main className="mx-auto w-full max-w-xl px-5 pb-10 pt-safe">
        <div className="flex items-center gap-2 pt-4">
          <button
            type="button"
            onClick={onBack}
            aria-label="返回首页"
            className="flex items-center gap-1 rounded-full bg-[var(--surface)] py-2 pl-2 pr-4 text-[15px]"
          >
            <ChevronLeft size={18} /> 返回
          </button>
          <h2 className="ml-2 text-xl font-semibold">
            {title} · {allWords.length} 词
          </h2>
        </div>

        {allWords.length === 0 ? (
          <p className="mt-16 text-center leading-relaxed text-[var(--dim)]">
            {isStudied ? (
              <>
                还没有已学词。
                <br />
                点「开始背词」学完一组，这里就会列出每个已学词。
              </>
            ) : (
              <>
                还没有错词。
                <br />
                背词时点过「不认识」或「模糊」的词会出现在这里，出错越多的排越靠前。
              </>
            )}
          </p>
        ) : (
          <>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={`搜索${title}`}
              placeholder="搜索汉字、假名、罗马音或释义"
              className="mt-5 w-full rounded-full bg-[var(--surface)] px-5 py-3 text-[15px] text-[var(--text)] shadow-[var(--panel-shadow)] outline-none placeholder:text-[var(--faint)]"
            />
            {!isStudied && (
              <p className="mt-3.5 text-sm text-[var(--dim)]">
                按出错次数从多到少排序（不认识 + 模糊）
              </p>
            )}
            {isStudied && (
              <div className="mt-3.5 flex flex-wrap gap-2" role="group" aria-label="按状态筛选">
                {filterOptions.map((option) => {
                  const selected = statusFilter === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={selected}
                      aria-label={`只看${option.label}，${option.count} 词`}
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
              <p className="mt-14 text-center leading-relaxed text-[var(--dim)]">
                没有找到符合的单词，换个关键词试试。
              </p>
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
                        {w.kanji}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-[var(--dim)]">
                          {w.kana} · {w.romaji}
                        </span>
                        <span className="line-clamp-2 text-[15px] leading-snug">{w.meaningZh}</span>
                        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          {!isStudied && (
                            <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--tile-red)] px-2 py-0.5 text-[11px] font-medium leading-4 tabular-nums text-[var(--grade-unknown-text)]">
                              出错 {w.unknownCount + w.fuzzyCount} 次 · 不认识 {w.unknownCount} · 模糊{" "}
                              {w.fuzzyCount}
                            </span>
                          )}
                          {status && (
                            <span
                              className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium leading-4 ${status.chipClass}`}
                            >
                              {status.label}
                            </span>
                          )}
                          <FreqChip book={w.book} freq={w.freq} />
                        </span>
                      </span>
                      <button
                        type="button"
                        aria-label={`朗读 ${w.kana}`}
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
  onExit,
}: {
  data: Overview;
  today: string;
  onExit: () => void;
}) {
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
    preloadAudio(queue.map((w) => w.audioFile));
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
    const answer = normalizeJapanese(typed);
    if (!answer) return false;
    // Another studied word with the identical Chinese meaning is an
    // equally correct translation, so accept it too.
    return pool
      .filter((w) => w.meaningZh === word.meaningZh)
      .some(
        (w) =>
          answer === normalizeJapanese(w.kanji) || answer === normalizeJapanese(w.kana),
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
      setMessage("先输入日语");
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
      setMessage("不对，再试一次");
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
    preloadAudio(round.map((w) => w.audioFile));
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => setFlipInstant(false)),
    );
  };

  const chipLabel = current
    ? `拼写练习${current.freq ? ` · ${current.book} ${current.freq}` : ""}`
    : "拼写练习";

  return (
    <div className="relative bg-[var(--bg)] text-[var(--text)]">
      <OneScreen>
        <header className="px-5 pb-1 pt-safe">
          <div className="relative flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={onExit}
              aria-label="结束拼写练习"
              className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
            >
              <X size={26} strokeWidth={2.2} />
            </button>
            <p
              className="text-[19px] font-bold tabular-nums tracking-wide text-[var(--text)]"
              aria-label={`拼写练习，已完成 ${doneCount} / ${sessionTotal}，答对 ${correctCount}`}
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
              <p className="text-2xl font-bold text-[var(--text)]">这一轮拼写完成了</p>
              <p className="mt-4 text-lg tabular-nums text-[var(--dim)]">
                答对{" "}
                <span className="font-bold text-[var(--tile-mint-text)]">{correctCount}</span>
                {" / "}
                {firstResults.size} 词
                {firstResults.size > 0 &&
                  `（${Math.round((correctCount / firstResults.size) * 100)}%）`}
              </p>
              {wrongWords.length > 0 && (
                <div className="mt-7 w-full max-w-md text-left">
                  <p className="text-sm font-medium text-[var(--dim)]">这轮没拼对的词</p>
                  <ul className="mt-2 divide-y divide-[var(--border)]">
                    {wrongWords.map((w) => (
                      <li key={w.id} className="flex items-center gap-3 py-2.5">
                        <span className="jp-serif w-24 shrink-0 text-xl leading-snug">
                          {w.kanji}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm text-[var(--dim)]">
                            {w.kana} · {w.romaji}
                          </span>
                          <span className="line-clamp-2 text-[15px] leading-snug">
                            {w.meaningZh}
                          </span>
                        </span>
                        <button
                          type="button"
                          aria-label={`朗读 ${w.kana}`}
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
                再练一轮
              </button>
              <button
                type="button"
                onClick={onExit}
                className="mt-3 h-14 w-full max-w-md rounded-full bg-[var(--surface)] text-lg font-semibold text-[var(--text)] shadow-[var(--panel-shadow)]"
              >
                返回首页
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
                    ? `${current.kanji}，${current.meaningZh}`
                    : `拼写题目，${current.meaningZh}`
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
                        <p className="text-sm text-[var(--dim)]">根据中文，写出日语</p>
                        <p className="mt-2 max-w-md text-[26px] font-semibold leading-snug text-[var(--text)]">
                          {current.meaningZh}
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
                            ? `提示：「${current.kana.charAt(0)}」开头 · 共 ${current.kana.length} 个假名`
                            : ""}
                        </p>
                        <div
                          className={`mt-1 w-full max-w-[320px] ${shaking ? "spelling-shake" : ""}`}
                          onAnimationEnd={() => setShaking(false)}
                        >
                          <label htmlFor="spelling-input" className="sr-only">
                            输入日语翻译
                          </label>
                          <input
                            id="spelling-input"
                            ref={inputRef}
                            type="text"
                            lang="ja"
                            value={input}
                            disabled={revealedOutcome != null}
                            tabIndex={revealedOutcome ? -1 : 0}
                            onFocus={primeSound}
                            onChange={(e) => handleInputChange(e.target.value)}
                            placeholder="输入汉字或假名"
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
                            aria-label="显示提示，第一个假名"
                            onClick={() => {
                              setHintShown(true);
                              inputRef.current?.focus();
                            }}
                            className="flex h-10 shrink-0 items-center gap-1 rounded-full bg-[var(--surface-2)] px-4 text-sm font-medium text-[var(--dim)] disabled:opacity-40"
                          >
                            <Lightbulb size={16} aria-hidden="true" />
                            提示
                          </button>
                          <button
                            type="button"
                            tabIndex={revealedOutcome ? -1 : 0}
                            aria-label="跳过，看正确答案，这个词本轮末尾还会再出现"
                            onClick={skip}
                            className="flex h-10 shrink-0 items-center gap-1 rounded-full bg-[var(--surface-2)] px-4 text-sm font-medium text-[var(--dim)]"
                          >
                            <SkipForward size={16} aria-hidden="true" />
                            跳过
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
                        aria-label={`朗读 ${current.kana}`}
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
                              <Check size={18} strokeWidth={3} aria-hidden="true" /> 答对了
                            </>
                          ) : (
                            "正确答案"
                          )}
                        </p>
                        <p
                          className="jp-serif mt-4 whitespace-nowrap leading-tight text-[var(--text)]"
                          style={{
                            fontSize:
                              current.kanji.length > 5
                                ? 30
                                : current.kanji.length > 4
                                  ? 34
                                  : current.kanji.length > 3
                                    ? 40
                                    : 46,
                          }}
                        >
                          {current.kanji}
                        </p>
                        <p className="mt-2.5 text-[17px] font-medium leading-snug tracking-wide text-[var(--text-2)]">
                          {current.kana}
                          <span className="ml-2.5 text-[15px] font-normal text-[var(--dim)]">
                            {current.romaji}
                          </span>
                        </p>
                        {(current.accent || current.pos) && (
                          <p className="mt-1.5 text-[13px] leading-snug tracking-wide text-[var(--dim)]">
                            {current.accent && <span>音调 {current.accent}</span>}
                            {current.accent && current.pos && <span> · </span>}
                            {current.pos && <span>{current.pos}</span>}
                          </p>
                        )}
                        <p className="mt-3.5 text-lg font-medium leading-relaxed text-[var(--text)]">
                          {current.meaningZh}
                        </p>
                        {revealedOutcome === "skipped" && input.trim() && (
                          <p className="mt-2 text-sm text-[var(--dim)]">
                            你写的：<span className="jp-serif">{input.trim()}</span>
                          </p>
                        )}
                        <div className="mt-5 w-full border-t border-[var(--border)] pt-4">
                          <div className="flex items-center justify-center gap-1">
                            <span className="text-xs font-medium tracking-[0.2em] text-[var(--faint)]">
                              例句
                            </span>
                            <button
                              type="button"
                              tabIndex={revealedOutcome ? 0 : -1}
                              aria-label="朗读例句"
                              onClick={() => playExampleAudio(current)}
                              className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-2)]"
                            >
                              <Volume2 size={18} aria-hidden="true" />
                            </button>
                          </div>
                          <p className="jp-serif mt-2 text-center text-[15px] leading-[1.75] text-[var(--text-2)]">
                            {current.exampleJa}
                          </p>
                          <p className="mt-1.5 text-center text-sm leading-relaxed text-[var(--dim)]">
                            {current.exampleZh}
                          </p>
                        </div>
                      </div>
                      {/* Fixed-height slot on the card back, so the
                          note never shifts the 解析 layout. */}
                      <p
                        role="status"
                        className="h-6 pt-2 text-center text-sm font-medium leading-6 text-[var(--dim)]"
                      >
                        {willReappear ? "这个词本轮末尾还会再出现一次" : ""}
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
                    aria-label="下一题"
                    className="h-14 w-full rounded-full bg-[#3d5afe] text-lg font-semibold text-white"
                  >
                    下一题
                  </button>
                ) : (
                  // No submit button: a correct answer flips the card
                  // by itself. This slot keeps the footer height (and
                  // says so); Enter checks a wrong answer.
                  <p
                    role="status"
                    className="flex h-14 w-full items-center justify-center rounded-full bg-[var(--surface-2)] text-[15px] font-medium text-[var(--dim)]"
                  >
                    输入正确，自动翻牌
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

function CountdownRing({ remainingMs, totalMs }: { remainingMs: number; totalMs: number }) {
  const fraction = totalMs > 0 ? Math.max(0, Math.min(1, remainingMs / totalMs)) : 0;
  const r = 13;
  const circumference = 2 * Math.PI * r;
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return (
    <span
      className="relative flex h-9 w-9 items-center justify-center"
      role="timer"
      aria-label={`还有 ${seconds} 秒显示释义`}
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

const GRADE_SEGMENTS: {
  grade: Grade;
  label: string;
  hint: string;
  aria: string;
  // Colour appears only while pressed: pale tint, coloured label and a
  // bold 3px coloured outline (inset shadow, so layout never shifts).
  pressedClass: string;
}[] = [
  {
    grade: "unknown",
    label: "不认识",
    hint: "本轮再现",
    aria: "Again 不认识（本轮还会回来，明天再复习）",
    pressedClass:
      "bg-[var(--grade-unknown-bg)] font-bold text-[var(--grade-unknown-text)] shadow-[inset_0_0_0_3px_var(--grade-unknown-ring)]",
  },
  {
    grade: "fuzzy",
    label: "模糊",
    hint: "1 天",
    aria: "模糊（明天在强化复习再看一次）",
    pressedClass:
      "bg-[var(--grade-fuzzy-bg)] font-bold text-[var(--grade-fuzzy-text)] shadow-[inset_0_0_0_3px_var(--grade-fuzzy-ring)]",
  },
  {
    grade: "known",
    label: "认识",
    hint: "3 天起",
    aria: "Know it 认识（按记忆曲线复习）",
    pressedClass:
      "bg-[var(--grade-known-bg)] font-bold text-[var(--grade-known-text)] shadow-[inset_0_0_0_3px_var(--grade-known-ring)]",
  },
  {
    grade: "mastered",
    label: "已掌握",
    hint: "不再出现",
    aria: "已掌握（不再出现；新词会自动补充一个）",
    pressedClass:
      "bg-[var(--grade-mastered-bg)] font-bold text-[var(--grade-mastered-text)] shadow-[inset_0_0_0_3px_var(--grade-mastered-ring)]",
  },
];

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
  active,
  shuffleDisabled,
  onShuffle,
  onSpeak,
}: {
  chipLabel: string;
  kana: string;
  active: boolean;
  shuffleDisabled: boolean;
  onShuffle: () => void;
  onSpeak: () => void;
}) {
  return (
    <div className="absolute inset-x-0 top-0 flex items-start justify-between px-5 pt-5">
      <button
        type="button"
        onClick={onShuffle}
        disabled={shuffleDisabled}
        tabIndex={active ? 0 : -1}
        aria-label="打乱剩余单词顺序"
        onPointerDown={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
        className="flex h-10 w-10 items-center justify-center text-[var(--dim)] disabled:opacity-30"
      >
        <Shuffle size={20} aria-hidden="true" />
      </button>
      <span className="mt-1 rounded-full bg-[var(--chip)] px-3.5 py-1 text-sm font-medium text-[var(--text-2)]">
        {chipLabel}
      </span>
      <button
        type="button"
        aria-label={`朗读 ${kana}`}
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
  onExit,
  onContinue,
  canContinue,
  onThemeChange,
}: {
  partition: PartitionKey;
  // 开始背词 / 复习 on the front page go straight into the cards; the
  // smaller partition buttons still open on the 今日学习计划 sheet.
  autoStart: boolean;
  data: Overview;
  today: string;
  onExit: () => void;
  // 继续学习 on the completion page: opens the next group, resolving
  // false when there is no next group to open.
  onContinue: () => Promise<boolean>;
  canContinue: boolean;
  onThemeChange: (t: Appearance | null) => void;
}) {
  const queryClient = useQueryClient();
  const meta = PARTITION_META[partition];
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
    preloadAudio(initialQueue.map((id) => allWords.get(id)?.audioFile));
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
          preloadAudio([replacement.audioFile]);
          setReplacementNote(true);
          if (noteTimer.current) window.clearTimeout(noteTimer.current);
          noteTimer.current = window.setTimeout(() => setReplacementNote(false), 2600);
        }
      }
    },
    onError: (_error, args) => {
      if (args.grade === "mastered") setPendingReplacement((n) => Math.max(0, n - 1));
      setSaveError("评分保存失败，请检查网络后重试");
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
    ? `${current.state === "new" ? "新词" : "复习"}${current.freq ? ` · ${current.book} ${current.freq}` : ""}`
    : isNewDeck
      ? "新词"
      : "复习";

  const header = (
    <header className="px-5 pb-1 pt-safe">
      <div className="relative flex items-center justify-between pt-2">
        <button
          type="button"
          onClick={onExit}
          aria-label="结束本次学习"
          className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
        >
          <X size={26} strokeWidth={2.2} />
        </button>
        <p
          className="text-[19px] font-bold tabular-nums tracking-wide text-[var(--text)]"
          aria-label={`已完成 ${doneCount} / ${sessionTotal}`}
        >
          {doneCount} / {sessionTotal}
        </p>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          aria-label="打开设置"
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
                  aria-label="关闭，返回首页"
                  className="flex h-10 w-10 items-center justify-center text-[var(--text-2)]"
                >
                  <X size={26} strokeWidth={2.2} />
                </button>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  aria-label="打开设置"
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
                    {isNewDeck ? "新词" : "复习"}
                  </span>
                </div>
                <section
                  aria-label="今日学习计划"
                  className="sheet-up absolute inset-x-0 bottom-0 rounded-t-[28px] bg-[var(--surface)] px-6 pb-safe pt-3 shadow-[0_-8px_32px_rgba(0,0,0,0.12)]"
                >
                  <span aria-hidden="true" className="mx-auto block h-1.5 w-12 rounded-full bg-[var(--faint)]" />
                  <h2 className="mt-5 text-[26px] font-bold leading-tight text-[var(--text)]">今日学习计划</h2>
                  <p className="mt-1.5 text-sm text-[var(--dim)]">
                    {meta.title}
                    {isNewDeck
                      ? ` · 今日新学 ${quotaCount}/${data.today.goal}（已掌握自动补新词）`
                      : " · 到期卡片优先"}
                  </p>
                  <div className="mt-5 grid grid-cols-2 gap-3.5">
                    <div className="rounded-[24px] bg-[var(--tile-mint)] px-4 py-6 text-center">
                      <p className="text-[17px] font-semibold text-[var(--tile-mint-text)]">待复习</p>
                      <p className="mt-2 text-5xl font-bold tabular-nums text-[var(--tile-mint-text)]">{reviewCount}</p>
                    </div>
                    <div className="rounded-[24px] bg-[var(--tile-lav)] px-4 py-6 text-center">
                      <p className="text-[17px] font-semibold text-[var(--tile-lav-text)]">新词</p>
                      <p className="mt-2 text-5xl font-bold tabular-nums text-[var(--tile-lav-text)]">{newCount}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStarted(true)}
                    disabled={queue.length === 0}
                    aria-label={`开始学习${meta.title}`}
                    className="mb-7 mt-6 h-14 w-full rounded-full bg-[#3d5afe] text-lg font-semibold text-white transition-opacity disabled:opacity-40"
                  >
                    开始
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
                  <p className="text-lg font-medium text-[var(--dim)]">已跳过认识的词，正在补充新词…</p>
                </div>
              ) : finished || !current ? (
                /* Completion page, after the user's reference photo but
                   simpler: medal, 完成， one row of this group's stats,
                   and 结束学习 / 继续学习 at the bottom. No emoji and
                   no self-test picker. */
                <section
                  aria-label="本组学习完成"
                  className="mx-auto flex h-full w-full max-w-md flex-col px-6 pb-safe pt-safe text-center"
                >
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center py-6">
                    <CompletionMedal />
                    <h2 className="mt-5 text-[28px] font-bold leading-tight tracking-wide text-[var(--text)]">
                      完成
                    </h2>
                    <dl
                      aria-label={`本组统计：记忆 ${memoryCount} 次，晋级 ${promotedCount} 词，已掌握 ${masteredCount} 词`}
                      className="mt-12 grid w-full grid-cols-3 divide-x divide-[var(--border)]"
                    >
                      <div className="px-2">
                        <dd className="text-[28px] font-bold leading-tight tabular-nums text-[var(--text)]">
                          {memoryCount}
                          <span className="ml-1 text-sm font-medium text-[var(--dim)]">次</span>
                        </dd>
                        <dt className="mt-1 text-sm text-[var(--dim)]">记忆</dt>
                      </div>
                      <div className="px-2">
                        <dd className="text-[28px] font-bold leading-tight tabular-nums text-[var(--text)]">
                          {promotedCount}
                          <span className="ml-1 text-sm font-medium text-[var(--dim)]">词</span>
                        </dd>
                        <dt className="mt-1 text-sm text-[var(--dim)]">晋级</dt>
                      </div>
                      <div className="px-2">
                        <dd className="text-[28px] font-bold leading-tight tabular-nums text-[var(--text)]">
                          {masteredCount}
                          <span className="ml-1 text-sm font-medium text-[var(--dim)]">词</span>
                        </dd>
                        <dt className="mt-1 text-sm text-[var(--dim)]">已掌握</dt>
                      </div>
                    </dl>
                  </div>
                  {(!canContinue || continueUnavailable) && (
                    <p role="status" className="pb-3 text-sm text-[var(--dim)]">
                      暂时没有下一组了
                    </p>
                  )}
                  <div className="flex shrink-0 flex-col gap-3 pb-6">
                    <button
                      type="button"
                      onClick={onExit}
                      aria-label="结束学习，返回首页"
                      className="h-14 w-full rounded-full bg-[var(--surface)] text-lg font-semibold text-[var(--text-2)] shadow-[var(--panel-shadow)]"
                    >
                      结束学习
                    </button>
                    <button
                      type="button"
                      onClick={handleContinue}
                      disabled={!canContinue || continuing || continueUnavailable}
                      aria-label={
                        !canContinue || continueUnavailable
                          ? "继续学习，暂时没有下一组"
                          : "继续学习下一组单词"
                      }
                      className="h-14 w-full rounded-full bg-[#3d5afe] text-lg font-semibold text-white transition-opacity disabled:opacity-40"
                    >
                      继续学习
                    </button>
                  </div>
                </section>
              ) : (
                <div className="h-full px-5 py-4">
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
                    aria-label={revealed ? `${current.kanji}，${current.meaningZh}，点按翻回正面` : `单词 ${current.kana}，点按显示释义`}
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
                          kana={current.kana}
                          active={!revealed}
                          shuffleDisabled={queue.length < 2}
                          onShuffle={shuffle}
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
                              fontSize: current.kana.length > 5 ? 42 : current.kana.length > 4 ? 50 : current.kana.length > 3 ? 60 : 72,
                            }}
                          >
                            {current.kana}
                          </p>
                          <p className="mt-5 text-xl text-[var(--dim)]">{current.romaji}</p>
                        </div>
                        <div className="relative flex items-center justify-center">
                          <p className="flex items-center gap-1.5 text-sm text-[var(--faint)]">
                            <Hand size={16} aria-hidden="true" />
                            点按翻卡
                          </p>
                          {revealMs > 0 && (
                            <span className="absolute bottom-0 right-0">
                              <CountdownRing remainingMs={remainingMs} totalMs={revealMs} />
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
                          kana={current.kana}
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
                              fontSize: current.kanji.length > 5 ? 30 : current.kanji.length > 4 ? 34 : current.kanji.length > 3 ? 40 : 46,
                            }}
                          >
                            {current.kanji}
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
                            {current.kana}
                            <span className="ml-2.5 text-[15px] font-normal text-[var(--dim)]">
                              {current.romaji}
                            </span>
                          </p>
                          {(current.accent || current.pos) && (
                            <p className="mt-1.5 text-[13px] leading-snug tracking-wide text-[var(--dim)]">
                              {current.accent && <span>音调 {current.accent}</span>}
                              {current.accent && current.pos && <span> · </span>}
                              {current.pos && <span>{current.pos}</span>}
                            </p>
                          )}
                          <p className="mt-3.5 text-lg font-medium leading-relaxed text-[var(--text)]">
                            {current.meaningZh}
                          </p>
                          {/* Example block: one centred column — label with
                              its speaker, the sentence, then the translation
                              directly beneath — so nothing pushes the text
                              off-centre and long examples wrap centred. */}
                          <div className="mt-5 w-full border-t border-[var(--border)] pt-4">
                            <div className="flex items-center justify-center gap-1">
                              <span className="text-xs font-medium tracking-[0.2em] text-[var(--faint)]">
                                例句
                              </span>
                              <button
                                type="button"
                                tabIndex={revealed ? 0 : -1}
                                aria-label="朗读例句"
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
                              {current.exampleJa}
                            </p>
                            <p className="mt-1.5 text-center text-sm leading-relaxed text-[var(--dim)]">
                              {current.exampleZh}
                            </p>
                          </div>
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
              <footer className="px-5 pb-safe">
                {/* Generous space below the hints so the grading bar
                    never sits cramped against the bottom edge. */}
                <div className="pb-7 pt-1">
                  {/* Reference-photo grading bar: one unified light-grey
                      pill with no border and no tinted segments; labels
                      are muted grey-navy. Only the pressed segment gets
                      colour — tint, coloured label, bold outline. The
                      2px gaps show the pale page as hairline dividers. */}
                  <div role="group" aria-label="评分" className="grid grid-cols-4 gap-[2px]">
                    {GRADE_SEGMENTS.map((seg, i) => {
                      const lit = litGrade === seg.grade;
                      const radius =
                        i === 0
                          ? "rounded-l-full"
                          : i === GRADE_SEGMENTS.length - 1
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
                    {GRADE_SEGMENTS.map((seg) => (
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
            已跳过认识的词，补充一个新词
          </p>
        )
      )}
      {settingsOpen && (
        <SettingsPanel data={data} today={today} onClose={() => setSettingsOpen(false)} onThemeChange={onThemeChange} />
      )}
    </div>
  );
}
