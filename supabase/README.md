# The dashboard backend on Supabase

The dashboard of this repo (`scripts/dashboard.py` + `dashboard/`) reads a
collected run from disk and serves it on `127.0.0.1`. This directory holds the
same backend ported to Supabase: the same data model in Postgres, the
screenshots in Storage, the same routes and the same rules (the token on every
call, "only checks can change") as edge functions, and the same page served
from `dashboard-supabase/`.

Nothing else of the repo changes: the testers, the traces and the local server
still work exactly as before. The Supabase port is a second front end over the
same runs, for when you want the map on a URL instead of on your machine.

## What lives where

| Path | What it is |
| --- | --- |
| `migrations/` | The schema: `mat_runs`, `mat_personas`, `mat_screens`, `mat_groups`, and the public `mat-screens` bucket. Applied as Supabase migrations `mat_dashboard_schema` and `mat_screens_bucket`. |
| `functions/mat-api/` | The API the dashboard talks to — a port of the HTTP server of `scripts/dashboard.py`: `GET /run`, `GET /screen`, `POST /trace`, `POST /notes`. |
| `functions/mat-import/` | The ingest: `reset`, `personas`, `screens`, `groups`, `files` (base64), `pull-meta` and `pull-files` (fetch payloads / screenshots from public URLs). |
| `import-snapshot/` | The demo run's ingest payloads as one JSON file per request (`001-reset.json` … `006-groups.json`), so an import can be driven entirely from a CDN with no Supabase egress and no local run data. |
| `../dashboard-supabase/` | The page, from `dashboard/`, pointed at `mat-api` by `config.js`. |
| `../scripts/supabase_import.py` | Reads a collected run with the repo's own `dashboard.load_run()` and loads it: rows, screenshots and the read-back check. |

## Secrets

Two project secrets (Supabase dashboard → Edge Functions → Secrets, or the
management API), both read by the functions at boot:

- `MAT_DASHBOARD_TOKEN` — what `mat-api` wants on every call, header
  `X-Dashboard-Token` or `?t=`, exactly the token the local server prints.
  The page link carries it after `#t=`. Without the secret the API is open.
- `MAT_IMPORT_KEY` — what `mat-import` wants in `X-Mat-Import-Key`. The
  dashboard never sees it; only `scripts/supabase_import.py` sends it.

The four `mat_*` tables have row level security on and no policies: anon and
authenticated clients see nothing. Everything goes through `mat-api`, which
uses the service role and checks the token itself.

## Load a run

```
python3 scripts/supabase_import.py --url https://<project-ref>.supabase.co \
    <collected run dir> [<another dir> ...] \
    [--run-id ID] [--title T] [--verify-only]
```

with `MAT_IMPORT_KEY` (and `MAT_DASHBOARD_TOKEN` for the read-back check) in
the environment. The script:

1. computes the run with `dashboard.load_run()` — the same grouping, titles,
   elements and notes the local server shows;
2. uploads every screenshot into `mat-screens`;
3. writes the run, the personas (trace, explored, notes, findings), the
   screens and the groups through `mat-import`;
4. reads the run back from `mat-api` and checks it matches the disk.

Re-running replaces the run with the same `--run-id` (a fresh reset each time).

## Load a run from a machine that cannot reach Supabase

A sandbox or CI job with restricted egress can still do the whole import:

```
python3 scripts/supabase_import.py --url https://<project-ref>.supabase.co \
    <run dir> --sql-out import-out/
```

That writes one `.sql` file per request under `import-out/sql/` — each a
`net.http_post` call of the `pg_net` extension, with the ingest key read from
`vault.decrypted_secrets` (or `--embed-key`). Run the files in name order
against the project's SQL (editor, connector, or `psql`). Screenshots are not
sent from the sandbox at all: by default `mat-import` pulls them from this
repo at HEAD through jsDelivr (`--files-from` to choose another base), so the
branch must be pushed first.

The `pg_net` and `vault` extensions must be enabled: `create extension if not
exists pg_net;` (vault ships with every project).

### `pull-meta` and the import snapshot

Besides direct payloads, `mat-import` accepts
`{"kind":"pull-meta","chunks":[url, ...]}`: it fetches each URL and ingests
whatever payload it holds (`reset`, `personas`, `screens`, `groups`). The
committed `import-snapshot/` directory is exactly that — one JSON file per
request, cut by `scripts/supabase_import.py --sql-out` and copied here — so a
fresh project can load the demo run's rows with a single `pg_net` call whose
URLs point at jsDelivr at a pinned commit:

```
https://cdn.jsdelivr.net/gh/<owner>/<repo>@<commit>/supabase/import-snapshot/demo-data/001-reset.json
```

The screenshots are not in the snapshot: `pull-files` requests fetch them from
this repo through the same CDN (see `--files-from` above). Each file entry's
`src` may be relative to `base`, or a full `https://` URL — a full URL is used
as-is, and the batches this repo ships use full jsDelivr URLs.

## Serve the page

`dashboard-supabase/` is static — any static file server works:

```
python3 -m http.server 8080 --bind 0.0.0.0 --directory dashboard-supabase
```

then open `http://localhost:8080/#t=<MAT_DASHBOARD_TOKEN>`, or the URL the
hosting gives you plus the same hash. Without the token the page shows the
same "open the link the dashboard printed" message as the local server.

For a public demo run, `config.js` can carry the token instead
(`token: "…"` next to `api`): the page then opens with nothing at all — no
link, no terminal. A `#t=` link and a token kept in the tab still win over
it, and deleting the line goes back to link-only access. This repo ships the
token of its demo run that way, since the run's screenshots are public
objects anyway.

## Notes on the port

- The edge functions run on Deno with `npm:@supabase/supabase-js@2` (the
  `jsr:` specifier of the same package does not boot on the hosted runtime).
- `POST /trace` keeps the rule of the local server: the steps must stay as
  explored. The trace as explored is stored next to the trace
  (`mat_personas.explored`), where the local server wrote
  `trace.explored.json`.
- Screenshots of a loaded run are public objects in `mat-screens` — the same
  trade `scripts/dashboard.py --export` makes for the online demo. The run
  payload, the traces and the saves stay behind the token.
- One request body stays well under the edge limits: batches are cut at
  `--batch-bytes` (120 000 characters) and screenshots travel at most 12 to a
  request.
