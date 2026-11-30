-- Local vision engine (sy-vision) + warning-letter approval workflow. 30 Nov 2026.
-- ADDITIVE ONLY: creates new tables / columns / buckets; nothing existing is changed, dropped or
-- rewritten, so it is safe on the live database and safe to run more than once.
-- Run in Supabase → SQL Editor → New query → paste → Run.

-- ---------------------------------------------------------------------------------------------
-- 1. Cameras (Settings → Attendance → Cameras): zones and tuning per entrance camera.
--    Camera passwords / RTSP addresses are NOT stored here; they stay on the engine PC.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.vision_cameras (
  camera_id      text primary key,               -- e.g. PERAMBRA-9 (store + NVR channel)
  store          text not null,
  name           text not null default '',
  enabled        boolean not null default true,
  fps            numeric not null default 4,
  roi            jsonb,                          -- [x1,y1,x2,y2] 0..1, region the detector looks at
  zone_outside   jsonb,                          -- polygon [[x,y],…] 0..1  (zone A)
  zone_threshold jsonb,                          -- polygon (zone B)
  zone_inside    jsonb,                          -- polygon (zone C)
  exclusions     jsonb not null default '[]',    -- polygons to ignore (mannequin plinth, poster)
  tuning         jsonb not null default '{}',    -- sensitivity, confirmation, static seconds …
  open_confirm_min  int not null default 10,     -- opening judged this long after the first entry
  close_confirm_min int not null default 20,     -- closing final only after this long with no movement
  updated_at     timestamptz not null default now(),
  updated_by     text
);
alter table public.vision_cameras enable row level security;

-- ---------------------------------------------------------------------------------------------
-- 2. Events from the engine (one row per confirmed crossing). Idempotent: event_id is the key.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.vision_events (
  event_id       text primary key,
  camera_id      text not null,
  store          text not null,
  kind           text not null check (kind in ('entry','exit')),
  event_at       timestamptz not null,            -- when it happened (camera / footage time)
  processed_at   timestamptz,                     -- when the engine processed it
  received_at    timestamptz not null default now(), -- when Care received it
  photo_at       timestamptz,                     -- when the evidence photo was taken
  op_day         date not null,                   -- operational day (India date of event_at)
  photo_path     text,
  track_id       int,
  confidence     numeric,
  flags          jsonb not null default '[]',
  box            jsonb,
  classification jsonb not null default '{}',
  category       text not null default 'unclassified'
                 check (category in ('customer','staff','store_manager','staff_unknown_role','unclassified','non_human')),
  age            text not null default 'unknown' check (age in ('adult','child','unknown')),
  source         text not null default 'live' check (source in ('live','recovery')),
  review_status  text check (review_status in ('needs_review','verified')),
  corrected_category text check (corrected_category in ('customer','staff','store_manager','unclassified','non_human')),
  corrected_age  text check (corrected_age in ('adult','child','unknown')),
  corrected_by   text,
  corrected_at   timestamptz,
  review_note    text,
  keep           boolean not null default false   -- photo kept beyond normal retention (opening / closing / letters)
);
create index if not exists vision_events_store_day on public.vision_events (store, op_day, event_at);
create index if not exists vision_events_review on public.vision_events (review_status, op_day) where review_status = 'needs_review';
alter table public.vision_events enable row level security;

-- ---------------------------------------------------------------------------------------------
-- 3. Health: latest status per camera + a log (for disclosing gaps), engine status.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.vision_health (
  camera_id   text primary key,
  store       text not null,
  state       text not null,
  payload     jsonb not null default '{}',
  reported_at timestamptz not null default now()
);
create table if not exists public.vision_health_log (
  id          bigserial primary key,
  camera_id   text not null,
  store       text not null,
  state       text not null,
  at          timestamptz not null default now()
);
create index if not exists vision_health_log_cam on public.vision_health_log (camera_id, at);
alter table public.vision_health enable row level security;
alter table public.vision_health_log enable row level security;

-- ---------------------------------------------------------------------------------------------
-- 4. Uniform model versions (trained locally from verified photos), logo / uniform references.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.vision_models (
  version     text primary key,
  model       jsonb not null,
  test        jsonb,
  baseline    jsonb,
  deployed    boolean not null default false,
  created_at  timestamptz not null default now(),
  deployed_at timestamptz,
  deployed_by text
);
alter table public.vision_models enable row level security;

create table if not exists public.vision_refs (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('logo','uniform_staff','uniform_manager','customer_black','customer_maroon','customer_other','mannequin','other')),
  view        text,                               -- front / rear / side
  store       text,
  path        text not null,
  note        text,
  created_by  text,
  created_at  timestamptz not null default now()
);
alter table public.vision_refs enable row level security;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('vision-photos', 'vision-photos', false, 5242880, array['image/jpeg','image/png'])
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------------------------
-- 5. Store opening / closing: the vision event behind the first entry / last exit.
-- ---------------------------------------------------------------------------------------------
alter table public.store_open_close add column if not exists open_entry_vision text;
alter table public.store_open_close add column if not exists close_exit_vision text;

-- ---------------------------------------------------------------------------------------------
-- 6. Warning letters: mandatory management review, statuses and full audit trail.
--    Existing letters keep their status ('sent' is shown as "Issued").
-- ---------------------------------------------------------------------------------------------
alter table public.warning_letters drop constraint if exists warning_letters_status_check;
alter table public.warning_letters add constraint warning_letters_status_check
  check (status in ('pending','under_review','returned','approved','rejected','sent','withdrawn','revoked'));
alter table public.warning_letters add column if not exists approved_by_name text;
alter table public.warning_letters add column if not exists approved_at timestamptz;
alter table public.warning_letters add column if not exists returned_note text;
alter table public.warning_letters add column if not exists review_started_at timestamptz;
alter table public.warning_letters add column if not exists evidence jsonb;  -- photos, timestamps, store, policy

create table if not exists public.warning_letter_audit (
  id         bigserial primary key,
  letter_id  uuid not null,
  action     text not null,   -- created, review_started, edited, approved, issued, rejected, returned, resubmitted, withdrawn, acknowledged, revoked, communication
  by_id      uuid,
  by_name    text,
  at         timestamptz not null default now(),
  detail     jsonb
);
create index if not exists warning_letter_audit_letter on public.warning_letter_audit (letter_id, at);
alter table public.warning_letter_audit enable row level security;
