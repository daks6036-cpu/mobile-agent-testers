-- The bucket that holds every screenshot of every run, one file per PNG.
-- Public: screenshots of the packed demo are public once hosted, as the static
-- export of scripts/dashboard.py already accepts; the run payload itself stays
-- behind the dashboard token.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('mat-screens', 'mat-screens', true, 5242880, array['image/png', 'image/svg+xml'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;
