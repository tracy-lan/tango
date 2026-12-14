// Build-time environment, injected by build.mjs via Bun's `define`
// (there is no Vite here; the VITE_ names are kept so the same values
// can be pasted into Vercel's env settings as documented in README).
interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
