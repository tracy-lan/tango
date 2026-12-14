-- Tango synced user data.
--
-- Run this once in the Supabase dashboard: SQL Editor -> New query ->
-- paste -> Run. Safe to re-run.
--
-- One row per signed-in user holding the app's whole local store
-- (progress, settings, study days) as JSON. `updated_at` mirrors the
-- store's own savedAt timestamp, which the client compares to decide
-- whether the cloud or the device copy is newer (see src/sync.ts).

create table if not exists public.user_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.user_state enable row level security;

-- Row-level security: a signed-in user can only ever read or write
-- their own row. No policies for the anon role, so signed-out
-- visitors (who hold the public anon key) cannot touch the table.
drop policy if exists "user_state_select_own" on public.user_state;
create policy "user_state_select_own"
  on public.user_state
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "user_state_insert_own" on public.user_state;
create policy "user_state_insert_own"
  on public.user_state
  for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "user_state_update_own" on public.user_state;
create policy "user_state_update_own"
  on public.user_state
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

grant select, insert, update on public.user_state to authenticated;
