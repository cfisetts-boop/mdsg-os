-- Agent Portal: saved takeoffs (page tags, matrix, elevation boxes + counts)
-- Run once in Supabase → SQL Editor → New query → paste → Run.

create table if not exists takeoff_portal_sessions (
  id          uuid primary key default gen_random_uuid(),
  job_id      text not null,
  name        text,
  file_name   text,
  page_count  int,
  data        jsonb not null default '{}'::jsonb,
  created_by  text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists takeoff_portal_sessions_job_idx on takeoff_portal_sessions (job_id, updated_at desc);

alter table takeoff_portal_sessions enable row level security;

drop policy if exists "portal sessions: signed-in users" on takeoff_portal_sessions;
create policy "portal sessions: signed-in users"
  on takeoff_portal_sessions for all
  to authenticated
  using (true) with check (true);
