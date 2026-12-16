// GitHub/Discord OAuth login (Supabase Auth) + whole-store cloud sync.
//
// The local store in src/api.ts stays the on-device source of truth
// and offline cache. When signed in, the same store JSON is mirrored
// to the user's row in public.user_state (see supabase/schema.sql),
// so progress follows the account between phone and webpage.
//
// Conflict rule, kept deliberately simple: compare the store's
// `savedAt` stamp with the cloud copy's — the newer one wins whole.
// Two guards keep that safe:
//   * a device with no real study history never overwrites cloud
//     progress (opening the app on a new phone must not wipe it), and
//     vice versa;
//   * local data left by a *different* account on this device is
//     never imported into the newly signed-in account.
// When both sides have progress but a timestamp is missing (data
// saved before sync existed), the two stores are merged entry by
// entry instead of one discarding the other.

import type { Session, SupabaseClient, User } from "@supabase/supabase-js";
import {
  emptyStore,
  getLocalStore,
  normalizeStore,
  replaceLocalStore,
  storeHasProgress,
  subscribeToStoreSaves,
  updateStoreProfile,
  type Profile,
  type Store,
} from "./api";
import { loadSupabase, supabaseConfigured } from "./supabase";
import { mergePinyinProgress } from "./pinyin";

export type OAuthProvider = "github" | "discord";
export type SyncStatus = "unconfigured" | "checking" | "signed-out" | "syncing" | "synced" | "error";

export interface SyncUser {
  id: string;
  name: string;
  email: string | null;
  avatarUrl: string | null;
  provider: string | null;
}

export interface AuthState {
  configured: boolean;
  user: SyncUser | null;
  status: SyncStatus;
  /** Nickname / preset avatar from the synced store. */
  profile: Profile;
  /** Last sign-in error (e.g. from the OAuth redirect), if any. */
  authError: string | null;
}

const OWNER_KEY = "tango-sync-owner";
const UPLOAD_DEBOUNCE_MS = 1500;
const RETRY_MS = 15_000;

let state: AuthState = {
  configured: supabaseConfigured,
  user: null,
  // "checking" until the initial session lookup / OAuth code
  // exchange settles, so the header never flashes 登录 at a
  // signed-in user returning from the provider.
  status: supabaseConfigured ? "checking" : "unconfigured",
  profile: {},
  authError: null,
};
const listeners = new Set<(s: AuthState) => void>();
let onStoreReplaced: (() => void) | null = null;
let initialized = false;
let client: SupabaseClient | null = null;
let currentUserId: string | null = null;
let initialSyncFor: string | null = null; // user id whose first sync finished
let initialSyncPromise: Promise<void> | null = null;
let uploadTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let uploadInFlight = false;
let uploadQueued = false;

function setState(patch: Partial<AuthState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener(state);
}

export function getAuthState(): AuthState {
  return state;
}

export function subscribeAuth(listener: (s: AuthState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function refreshProfile() {
  const profile = getLocalStore().profile ?? {};
  if (JSON.stringify(profile) !== JSON.stringify(state.profile)) setState({ profile });
}

/** Save nickname / preset avatar; syncs with the store when signed in. */
export function updateProfile(patch: Profile) {
  const profile = updateStoreProfile(patch);
  setState({ profile });
}

function toSyncUser(user: User): SyncUser {
  const meta = user.user_metadata ?? {};
  const name =
    (typeof meta.full_name === "string" && meta.full_name) ||
    (typeof meta.name === "string" && meta.name) ||
    (typeof meta.user_name === "string" && meta.user_name) ||
    user.email ||
    "已登录";
  const avatar =
    (typeof meta.avatar_url === "string" && meta.avatar_url) ||
    (typeof meta.picture === "string" && meta.picture) ||
    null;
  return {
    id: user.id,
    name,
    email: user.email ?? null,
    avatarUrl: avatar,
    provider: user.app_metadata?.provider ?? null,
  };
}

// --- Pure sync decision (exported for tests) ---

export type SyncDecision =
  | { action: "upload-local" }
  | { action: "use-cloud"; store: Store; savedAt: string }
  | { action: "merge"; store: Store }
  | { action: "reset-upload" };

export function mergeStores(local: Store, cloud: Store): Store {
  const progress: Store["progress"] = { ...cloud.progress };
  for (const [key, entry] of Object.entries(local.progress)) {
    const other = progress[key];
    if (!other) {
      progress[key] = entry;
      continue;
    }
    const entryTime = entry.lastReviewedAt ?? "";
    const otherTime = other.lastReviewedAt ?? "";
    const entryCount = entry.knownCount + entry.unknownCount + entry.fuzzyCount;
    const otherCount = other.knownCount + other.unknownCount + other.fuzzyCount;
    if (entryTime > otherTime || (entryTime === otherTime && entryCount > otherCount)) {
      progress[key] = entry;
    }
  }
  const studyDays: Store["studyDays"] = { ...cloud.studyDays };
  for (const [day, entry] of Object.entries(local.studyDays)) {
    const other = studyDays[day];
    studyDays[day] = other
      ? {
          seconds: Math.max(entry.seconds, other.seconds),
          reviews: Math.max(entry.reviews, other.reviews),
          wordsSeen: Math.max(entry.wordsSeen, other.wordsSeen),
        }
      : entry;
  }
  return {
    settings: cloud.settings,
    profile: { ...cloud.profile, ...local.profile },
    progress,
    // Favourites union: starring on either device survives the merge.
    favourites: [...new Set([...(cloud.favourites ?? []), ...(local.favourites ?? [])])],
    // Pinyin mastery: per-tile max, practice on either device survives.
    pinyin: mergePinyinProgress(cloud.pinyin ?? {}, local.pinyin ?? {}),
    studyDays,
    savedAt: new Date().toISOString(),
  };
}

export function decideSync(args: {
  local: Store;
  cloud: Store | null;
  cloudUpdatedAt: string | null;
  ownerMismatch: boolean;
}): SyncDecision {
  const { local, cloud, cloudUpdatedAt, ownerMismatch } = args;
  if (ownerMismatch) {
    // This device's local data belongs to another account: never
    // import it. Take the cloud copy, or start fresh if there is none.
    if (cloud) {
      return { action: "use-cloud", store: cloud, savedAt: cloud.savedAt ?? cloudUpdatedAt ?? new Date().toISOString() };
    }
    return { action: "reset-upload" };
  }
  if (!cloud) return { action: "upload-local" }; // first sign-in: import local
  const cloudSavedAt = cloud.savedAt ?? cloudUpdatedAt ?? undefined;
  const localProgress = storeHasProgress(local);
  const cloudProgress = storeHasProgress(cloud);
  if (localProgress && !cloudProgress) return { action: "upload-local" };
  if (cloudProgress && !localProgress) {
    return { action: "use-cloud", store: cloud, savedAt: cloudSavedAt ?? new Date().toISOString() };
  }
  if (!localProgress && !cloudProgress) {
    // Neither side studied yet: cloud settings win, nothing to lose.
    return { action: "use-cloud", store: cloud, savedAt: cloudSavedAt ?? new Date().toISOString() };
  }
  // Both sides have real progress.
  if (!local.savedAt || !cloudSavedAt) {
    return { action: "merge", store: mergeStores(local, cloud) };
  }
  if (local.savedAt > cloudSavedAt) return { action: "upload-local" };
  return { action: "use-cloud", store: cloud, savedAt: cloudSavedAt };
}

// --- Cloud read/write ---

async function uploadStore(userId: string): Promise<boolean> {
  if (!client) return false;
  const store = getLocalStore();
  const { error } = await client.from("user_state").upsert(
    {
      user_id: userId,
      state: store,
      updated_at: store.savedAt ?? new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  return !error;
}

function scheduleUpload() {
  if (!currentUserId) return;
  if (uploadTimer) clearTimeout(uploadTimer);
  uploadTimer = setTimeout(() => void runUpload(), UPLOAD_DEBOUNCE_MS);
}

async function runUpload() {
  const userId = currentUserId;
  if (!userId || !client) return;
  if (initialSyncFor !== userId) {
    // Wait for the sign-in reconciliation first; it compares
    // timestamps and uploads the winner itself.
    uploadQueued = true;
    return;
  }
  if (uploadInFlight) {
    uploadQueued = true;
    return;
  }
  uploadInFlight = true;
  setState({ status: "syncing" });
  let ok = false;
  try {
    ok = await uploadStore(userId);
  } catch {
    ok = false;
  }
  uploadInFlight = false;
  if (currentUserId !== userId) return; // signed out / switched meanwhile
  if (ok) {
    try {
      localStorage.setItem(OWNER_KEY, userId);
    } catch {
      // Owner marker is a safety nicety, not required to function.
    }
    setState({ status: "synced" });
  } else {
    // Local cache still holds everything; retry in the background
    // and on the next change / reconnect.
    setState({ status: "error" });
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => void runUpload(), RETRY_MS);
  }
  if (uploadQueued) {
    uploadQueued = false;
    scheduleUpload();
  }
}

async function initialSync(user: User) {
  if (!client) return;
  setState({ user: toSyncUser(user), status: "syncing" });
  try {
    // Loop so a grade made while the fetch was in flight is not
    // clobbered: if the local store changed under us, re-decide
    // with the fresh copy (its savedAt is now the newest).
    for (let attempt = 0; attempt < 3; attempt++) {
      const localBefore = getLocalStore();
      const { data, error } = await client
        .from("user_state")
        .select("state, updated_at")
        .eq("user_id", user.id)
        .maybeSingle();
      if (error) throw error;
      if (currentUserId !== user.id) return;
      const local = getLocalStore();
      if (local.savedAt !== localBefore.savedAt && storeHasProgress(local) && attempt < 2) {
        continue;
      }
      const cloud = data ? normalizeStore(data.state) : null;
      let owner: string | null = null;
      try {
        owner = localStorage.getItem(OWNER_KEY);
      } catch {
        owner = null;
      }
      const decision = decideSync({
        local,
        cloud,
        cloudUpdatedAt: data?.updated_at ?? null,
        ownerMismatch: owner !== null && owner !== user.id,
      });
      if (decision.action === "use-cloud") {
        replaceLocalStore(decision.store, decision.savedAt);
        onStoreReplaced?.();
        refreshProfile();
      } else if (decision.action === "merge") {
        replaceLocalStore(decision.store, decision.store.savedAt ?? new Date().toISOString());
        onStoreReplaced?.();
        refreshProfile();
        if (!(await uploadStore(user.id))) throw new Error("merge upload failed");
      } else if (decision.action === "reset-upload") {
        replaceLocalStore(emptyStore(), new Date().toISOString());
        onStoreReplaced?.();
        refreshProfile();
        if (!(await uploadStore(user.id))) throw new Error("reset upload failed");
      } else {
        if (!(await uploadStore(user.id))) throw new Error("import upload failed");
      }
      try {
        localStorage.setItem(OWNER_KEY, user.id);
      } catch {
        // See runUpload.
      }
      initialSyncFor = user.id;
      setState({ status: "synced" });
      if (uploadQueued) {
        uploadQueued = false;
        scheduleUpload();
      }
      return;
    }
  } catch {
    if (currentUserId === user.id) {
      // Signed in but sync failed (offline, table missing, …). The
      // app keeps working locally; the next store change retries the
      // upload, which creates/updates the row.
      initialSyncFor = user.id;
      setState({ status: "error" });
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => void runUpload(), RETRY_MS);
    }
  }
}

function handleSession(session: Session | null, event?: string) {
  const user = session?.user ?? null;
  if (!user) {
    // Only an explicit sign-out (or our own signOut()) may clear a
    // known user. INITIAL_SESSION / token events carrying a stale
    // null session must not race the OAuth return and flip the UI
    // back to 登录 — that was the reported bug.
    if (currentUserId && event && event !== "SIGNED_OUT") return;
    currentUserId = null;
    initialSyncFor = null;
    if (uploadTimer) clearTimeout(uploadTimer);
    if (retryTimer) clearTimeout(retryTimer);
    setState({ user: null, profile: {}, status: supabaseConfigured ? "signed-out" : "unconfigured" });
    return;
  }
  if (currentUserId === user.id && (initialSyncFor === user.id || initialSyncPromise)) {
    setState({ user: toSyncUser(user) }); // token refresh / duplicate event
    return;
  }
  currentUserId = user.id;
  refreshProfile();
  initialSyncPromise = initialSync(user).finally(() => {
    initialSyncPromise = null;
  });
  void initialSyncPromise;
}

/** Start auth + sync. Safe to call once from the app root. */
export function initAuth(onReplaced: () => void) {
  onStoreReplaced = onReplaced;
  if (initialized || !supabaseConfigured) return;
  initialized = true;

  subscribeToStoreSaves(() => { refreshProfile(); scheduleUpload(); });
  window.addEventListener("online", () => {
    if (currentUserId && state.status === "error") void runUpload();
  });
  // Best-effort flush when the tab/app is backgrounded or closed.
  const flush = () => {
    if (currentUserId && uploadTimer) {
      clearTimeout(uploadTimer);
      uploadTimer = null;
      void runUpload();
    }
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
  window.addEventListener("pagehide", flush);

  void (async () => {
    client = await loadSupabase();
    if (!client) return;
    // Subscribe first so no event is missed, but handleSession
    // ignores stale null sessions once a user is known.
    client.auth.onAuthStateChange((event, session) => {
      // Defer: calling Supabase APIs synchronously inside this
      // callback can deadlock on the auth lock.
      setTimeout(() => handleSession(session, event), 0);
    });
    try {
      const params = new URLSearchParams(window.location.search);
      const code = params.get("code");
      const oauthError = params.get("error_description") ?? params.get("error");
      if (oauthError) {
        setState({ authError: oauthError });
        stripAuthParams();
      } else if (code) {
        // Returning from GitHub/Discord: exchange the PKCE code
        // explicitly and await it BEFORE reading the session.
        // (detectSessionInUrl is off; relying on it raced the
        // initial getSession()/INITIAL_SESSION null and left the
        // header showing 登录 after a successful login.)
        const { data, error } = await client.auth.exchangeCodeForSession(code);
        if (error) {
          setState({ authError: error.message });
        } else if (data.session) {
          handleSession(data.session, "SIGNED_IN");
          stripAuthParams(); // only once the session exists
          return;
        }
      }
      // Implicit-flow fallback (#access_token=…), if ever used.
      if (window.location.hash.includes("access_token=")) {
        const hash = new URLSearchParams(window.location.hash.slice(1));
        const accessToken = hash.get("access_token");
        const refreshToken = hash.get("refresh_token");
        if (accessToken && refreshToken) {
          const { data, error } = await client.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          });
          if (!error && data.session) {
            handleSession(data.session, "SIGNED_IN");
            stripAuthParams();
            return;
          }
          if (error) setState({ authError: error.message });
        }
      }
      const { data, error } = await client.auth.getSession();
      if (error) setState({ authError: error.message });
      handleSession(data.session, "INITIAL_SESSION");
      if (!data.session && state.status === "checking") {
        setState({ status: "signed-out" });
      }
    } catch (e) {
      setState({
        authError: e instanceof Error ? e.message : "登录状态检查失败",
        status: currentUserId ? state.status : "signed-out",
      });
    }
  })();
}

function stripAuthParams() {
  if (/[?#&](code|state|error|error_description|access_token|refresh_token)=/.test(window.location.href)) {
    window.history.replaceState(null, "", window.location.pathname);
  }
}

/** Redirect to GitHub/Discord via Supabase. Returns an error message or null. */
export async function signInWithProvider(provider: OAuthProvider): Promise<string | null> {
  const supabase = client ?? (await loadSupabase());
  if (!supabase) return "同步未配置";
  client = supabase;
  const { error } = await supabase.auth.signInWithOAuth({
    provider,
    options: {
      // Back to wherever the app is served from (production domain,
      // localhost, or a subpath) — must be allow-listed in Supabase
      // Auth → URL Configuration (see README).
      redirectTo: window.location.origin + window.location.pathname,
    },
  });
  return error ? error.message : null;
}

export async function signOut(): Promise<void> {
  // Local progress stays on this device as the offline cache; the
  // owner marker stays too, so a different account signing in next
  // won't import it (see decideSync).
  await client?.auth.signOut();
  handleSession(null, "SIGNED_OUT");
}
