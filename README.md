# Tango (standalone)

Live: https://tango-lac.vercel.app

Tango, Japanese JLPT vocabulary flashcard app with spaced repetition —
standalone web version, deployable to Vercel (or any static host)
without Muse.

Five vocabulary books (N5 807 / N4 757 / N3 1,818 / N2 3,214 /
N1 4,058 words), 开始背词 / 复习 / 拼写练习 / 已学词 / 错词本，
memory-curve grading （不认识 / 模糊 / 认识 / 已掌握）, daily
genuinely-new-word goal, settings (goal / countdown / light-dark),
3D flip cards with thickness, grading sound effects, 思源黑体
(Source Han Sans SC via Noto Sans SC), and original pronunciation
recordings streamed lazily from the source deck's CDN.

## How it differs from the Muse version

The Muse version stores progress server-side (SQLite via
`@hatch/space-sdk`). This version is a static single-page app: the
same action logic runs in the browser (`src/api.ts`) and progress,
settings, and study days persist in **localStorage** on each device.

Optionally, signing in with **Google or GitHub** (Supabase Auth, no
email/password login) syncs that same data to the account, so phone
and webpage share one progress. Signed out — or in a build without
the Supabase env vars below — the app is purely local exactly as
before, and clearing site data resets that device's copy. See
"Login + synced progress" for setup.

Word data: egg rolls JLPT 一万词 deck
(https://github.com/5mdld/anki-jlpt-decks), CC BY-NC 4.0 —
non-commercial use, attribution required. Audio streams from that
repo via jsDelivr/GitHub raw at runtime; none is redistributed here.

## Develop

```sh
bun install
bun run build     # -> dist/ (static files)
bun run dev       # rebuild on change; serve dist/ with any static server
bun run typecheck
```

## Login + synced progress (Supabase)

Login is Google/GitHub OAuth only. Each user's whole store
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
   - **Google**: create an OAuth client in Google Cloud Console
     (APIs & Services → Credentials → OAuth client ID → Web
     application). Authorized redirect URI:
     `https://<project-ref>.supabase.co/auth/v1/callback`.
     Paste the client ID/secret into the Supabase Google provider
     and enable it.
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
still shows, but the Google/GitHub buttons are disabled with a note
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
