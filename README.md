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
settings, and study days persist in **localStorage** — per browser,
per device, no account, no sync. Clearing site data resets progress.
No environment variables or backend services are required.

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

## Deploy to Vercel

No env vars needed. `vercel.json` already sets install/build/output.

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
anyone can open; each visitor gets their own local progress.

## Adding synced progress later (optional)

To sync across devices you'd add serverless functions
(`api/` routes on Vercel) plus a database (e.g. Neon Postgres via
Vercel Marketplace, `DATABASE_URL` env var) and some identity
(sign-in or a sync code), then swap the localStorage store in
`src/api.ts` for fetch calls with localStorage as offline fallback.
Not included — the static version needs none of it.
