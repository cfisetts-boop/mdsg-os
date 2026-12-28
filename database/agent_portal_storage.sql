-- Agent Portal: keep each job's plan set PDF in Supabase Storage (bucket "plan-sets")
-- Run once in Supabase -> SQL Editor -> New query -> paste -> Run.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('plan-sets', 'plan-sets', false, 524288000, array['application/pdf'])
on conflict (id) do nothing;

drop policy if exists "plan-sets read"   on storage.objects;
drop policy if exists "plan-sets upload" on storage.objects;
drop policy if exists "plan-sets update" on storage.objects;
drop policy if exists "plan-sets delete" on storage.objects;

create policy "plan-sets read"   on storage.objects for select to authenticated using (bucket_id = 'plan-sets');
create policy "plan-sets upload" on storage.objects for insert to authenticated with check (bucket_id = 'plan-sets');
create policy "plan-sets update" on storage.objects for update to authenticated using (bucket_id = 'plan-sets');
create policy "plan-sets delete" on storage.objects for delete to authenticated using (bucket_id = 'plan-sets');
