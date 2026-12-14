// Supabase client, created only when the build was given
// VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY (see README "Login +
// synced progress"). Without them the app is purely local, exactly as
// before: no login, no network calls for user data.
//
// The anon key is safe to ship in the browser bundle — row-level
// security on public.user_state (supabase/schema.sql) restricts every
// signed-in user to their own row. Never put the service_role key in
// a VITE_ variable; it bypasses RLS.

import type { SupabaseClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL?.trim() ?? "";
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim() ?? "";

export const supabaseConfigured = url.length > 0 && anonKey.length > 0;

let clientPromise: Promise<SupabaseClient> | null = null;

/**
 * Lazily load @supabase/supabase-js (code-split by the bundler) so the
 * purely local build doesn't pay for it in the main bundle. Returns
 * null when sync is not configured.
 */
export function loadSupabase(): Promise<SupabaseClient | null> {
  if (!supabaseConfigured) return Promise.resolve(null);
  clientPromise ??= import("@supabase/supabase-js").then(({ createClient }) =>
    createClient(url, anonKey, {
      auth: {
        // Keep the user signed in across visits on this device, and
        // complete the GitHub/Discord OAuth redirect back to the app.
        persistSession: true,
        autoRefreshToken: true,
        // Manual handling in sync.ts: explicit PKCE code exchange
        // before the first getSession(), so a stale null-session
        // event can never race and wipe the signed-in state.
        detectSessionInUrl: false,
        flowType: "pkce",
      },
    }),
  );
  return clientPromise;
}
