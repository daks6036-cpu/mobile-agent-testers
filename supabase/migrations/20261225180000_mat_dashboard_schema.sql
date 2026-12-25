-- mobile-agent-testers on Supabase: schema of the dashboard backend.
-- Everything is prefixed mat_ (mobile-agent-testers) so it cannot collide with
-- other projects that share this database. The tables mirror what
-- scripts/dashboard.py:load_run() computes from a collected run folder.

-- One row per collected run (roots given to scripts/dashboard.py, or --demo).
create table if not exists public.mat_runs (
  id         text primary key,              -- 'demo-data', or the run folder names joined
  title      text not null,                 -- what the page shows as the run name
  app_name   text,                          -- optional, from demo.json of a packed demo
  demo_note  text,                          -- optional note shown by the static demo
  source     jsonb not null default '{}'::jsonb,   -- where the run came from (demo.json, SOURCE.md, roots)
  created_at timestamptz not null default now()
);

-- One row per trace folder: a persona run, or a map maker run (mapper = true).
-- trace/notes/findings hold trace.json, trace.notes.json and findings.json.
-- explored holds the trace as explored (trace.explored.json): a save may add
-- or edit checks, never the steps.
create table if not exists public.mat_personas (
  run_id   text not null references public.mat_runs(id) on delete cascade,
  key      text not null,                  -- the folder path in the run, e.g. '1/anna/results/anna/map-01'
  mapper   boolean not null default false, -- a map maker run, not a persona
  trace    jsonb not null,
  explored jsonb,
  notes    jsonb not null default '{"schema":"mobile-agent-testers.notes/0","screens":{},"steps":{}}'::jsonb,
  findings jsonb,
  primary key (run_id, key)
);

-- One row per screenshot: the PNG lives in storage, this row carries what
-- load_run() read from the screen tree next to it.
create table if not exists public.mat_screens (
  run_id       text not null,
  persona_key  text not null,
  nn           text not null,               -- '01', as in trace evidence and file names
  file         text not null,               -- '01.png'
  title        text not null default '',    -- a short name read from the screen
  grp          text not null,               -- the screen group it belongs to, 'g3'
  elements     jsonb not null default '[]'::jsonb,  -- named elements: label, id, bounds, clickable
  saliency     jsonb,                       -- optional [[x, y, weight], ...] from a model
  storage_path text not null,               -- object path in the mat-screens bucket
  url          text not null,               -- public URL of the screenshot
  primary key (run_id, persona_key, nn),
  foreign key (run_id, persona_key) references public.mat_personas(run_id, key) on delete cascade
);

-- The screen groups load_run() computes: screenshots of the same screen, by any
-- tester, in any language, text size or device. The page merges groups further
-- by hand (notes.sameAs) on top of this, keeping this list as groups0.
create table if not exists public.mat_groups (
  run_id  text not null references public.mat_runs(id) on delete cascade,
  gid     text not null,                    -- 'g1'
  title   text not null default '',
  count   integer not null default 0,       -- screenshots in the group
  members jsonb not null default '[]'::jsonb,  -- [{key, nn}, ...]
  primary key (run_id, gid)
);

create index if not exists mat_screens_run_idx on public.mat_screens (run_id, persona_key);

-- Private by default: no policies, so anon and authenticated clients see
-- nothing. Reads and writes go only through the mat-api edge function, which
-- uses the service role and checks the dashboard token on every call, exactly
-- like the local server of scripts/dashboard.py.
alter table public.mat_runs     enable row level security;
alter table public.mat_personas enable row level security;
alter table public.mat_screens  enable row level security;
alter table public.mat_groups   enable row level security;
