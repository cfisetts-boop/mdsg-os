-- Agent Portal: team editing (who is working on a takeoff, so others watch it live
-- instead of overwriting each other). Run once in Supabase -> SQL Editor -> New query -> paste -> Run.
alter table takeoff_portal_sessions add column if not exists editing_by text;
alter table takeoff_portal_sessions add column if not exists editing_at timestamptz;
