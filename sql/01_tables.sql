-- =====================================================================
-- 01_tables.sql  —  Nikunj Marg: all 12 tables
-- Run once, top to bottom, in the Supabase SQL Editor.
--
-- Conventions used everywhere below:
--   * X_id always means "the id of a row in table X".
--   * IDs are random UUIDs, created by the database (gen_random_uuid()).
--   * Times are stored as `timestamptz` (an exact moment in time).
--     Functions convert to IST (Asia/Kolkata) when they compare or show
--     dates, so a phone's clock or time zone can never change "today".
--   * Rules that involve only one row live here as CHECK constraints.
--     Rules that need other rows or "today" (date window, daily limit,
--     max 4 admins) are enforced later inside the Postgres functions.
-- =====================================================================


-- Extension needed for the "timelines of one title never overlap" rule.
create extension if not exists btree_gist with schema extensions;


-- ---------------------------------------------------------------------
-- 1. users — participants and admins
-- ---------------------------------------------------------------------
create table public.users (
  user_id              uuid primary key default gen_random_uuid(),

  email                text not null
    check (email = lower(trim(email)))                       -- stored lowercase, no spaces
    check (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),             -- basic shape: x@y.z
  pin_hash             text,                                  -- never the PIN itself
  user_name            text not null
    check (length(trim(user_name)) between 1 and 100),
  role                 text not null default 'user'
    check (role in ('user', 'admin', 'head_admin')),
  status               text                                   -- empty (null) = may generate a PIN
    check (status in ('pending', 'approved', 'rejected', 'blocked')),
  failed_tries         integer not null default 0
    check (failed_tries >= 0),
  locked               boolean not null default false,
  profile              jsonb not null default '{}'::jsonb,   -- extra fields added later
  created_at           timestamptz not null default now(),

  approved_at          timestamptz,
  approved_by_user_id  uuid references public.users (user_id),
  rejected_at          timestamptz,
  rejected_by_user_id  uuid references public.users (user_id),
  blocked_at           timestamptz,
  blocked_by_user_id   uuid references public.users (user_id),
  entries_delete_after timestamptz,

  -- Empty status means the PIN was deleted.
  constraint users_empty_status_has_no_pin
    check (status is not null or pin_hash is null),
  -- Pending and approved users must have a PIN.
  constraint users_active_status_has_pin
    check (status not in ('pending', 'approved') or pin_hash is not null)
);

-- One account per email.
create unique index users_email_unique on public.users (email);

-- Only one head admin can exist at a time.
create unique index users_single_head_admin
  on public.users (role) where role = 'head_admin';


-- ---------------------------------------------------------------------
-- 2. categories — top-level groups (e.g. "Naam Jap")
-- ---------------------------------------------------------------------
create table public.categories (
  category_id    uuid primary key default gen_random_uuid(),
  category_name  text not null
    check (length(trim(category_name)) between 1 and 100)
);

-- "Sales" and "sales" count as the same name.
create unique index categories_name_unique
  on public.categories (lower(category_name));


-- ---------------------------------------------------------------------
-- 3. titles — the specific task; each belongs to exactly one category
-- ---------------------------------------------------------------------
create table public.titles (
  title_id     uuid primary key default gen_random_uuid(),
  category_id  uuid not null references public.categories (category_id),
  title_name   text not null
    check (length(trim(title_name)) between 1 and 150)
);

-- No duplicate title names inside the same category.
create unique index titles_name_unique_per_category
  on public.titles (category_id, lower(title_name));


-- ---------------------------------------------------------------------
-- 4. timelines — one period of a title, with its target and rules
-- ---------------------------------------------------------------------
create table public.timelines (
  timeline_id                      uuid primary key default gen_random_uuid(),
  title_id                         uuid not null references public.titles (title_id),
  start_date                       date not null,
  end_date                         date not null,
  target_points                    numeric(14, 2) not null
    check (target_points > 0),                     -- per person
  max_submissions_per_day          integer not null default 2
    check (max_submissions_per_day >= 1),          -- per person, per entry date
  backdate_entry_allowed           boolean not null default false,
  lock_date                        date,   -- entries up to this date are locked: see private.date_window in 03
  recalc_on_change                 boolean not null default false,

  constraint timelines_dates_in_order
    check (end_date >= start_date),
  -- If back-dating is off, there is no lock date.
  constraint timelines_no_lock_date_when_backdate_off
    check (backdate_entry_allowed or lock_date is null),
  -- If set, the lock date must fall inside the timeline.
  constraint timelines_lock_date_inside_timeline
    check (lock_date is null
           or lock_date between start_date and end_date),
  -- Timelines of the same title never overlap.
  constraint timelines_no_overlap_per_title
    exclude using gist (
      title_id with =,
      daterange(start_date, end_date, '[]') with &&
    )
);


-- ---------------------------------------------------------------------
-- 5. entry_types — shared list of work types (e.g. "Radha Naam")
-- ---------------------------------------------------------------------
create table public.entry_types (
  entry_type_id    uuid primary key default gen_random_uuid(),
  entry_type_name  text not null
    check (length(trim(entry_type_name)) between 1 and 100)
);

create unique index entry_types_name_unique
  on public.entry_types (lower(entry_type_name));


-- ---------------------------------------------------------------------
-- 6. timeline_points — which types a timeline accepts, and their points
--    e.g. Radha Naam = 1, Radhavallabh Shri Harivansh = 4
-- ---------------------------------------------------------------------
create table public.timeline_points (
  timeline_id      uuid not null references public.timelines (timeline_id),
  entry_type_id    uuid not null references public.entry_types (entry_type_id),
  points_per_unit  numeric(10, 2) not null
    check (points_per_unit > 0),
  primary key (timeline_id, entry_type_id)        -- the pair is the key
);


-- ---------------------------------------------------------------------
-- 7. sessions — one row per login, until logout or 20 min idle
-- ---------------------------------------------------------------------
create table public.sessions (
  session_id        uuid primary key default gen_random_uuid(),  -- shown in event_log; NOT the sign-in key
  user_id           uuid not null references public.users (user_id),
  token_hash        text not null,           -- hash of the secret the phone holds
  started_at        timestamptz not null default now(),
  last_activity_at  timestamptz not null default now(),
  ended_at          timestamptz,
  end_reason        text
    check (end_reason in ('logout', 'timeout')),

  -- Ended sessions have a reason; open ones have neither.
  constraint sessions_end_fields_together
    check ((ended_at is null) = (end_reason is null))
);

create unique index sessions_token_hash_unique on public.sessions (token_hash);
create index sessions_user_idx on public.sessions (user_id);


-- ---------------------------------------------------------------------
-- 8. submissions — one row per successful Submit
-- ---------------------------------------------------------------------
create table public.submissions (
  submission_id  uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.users (user_id),
  timeline_id    uuid not null references public.timelines (timeline_id),
  chosen_date    date not null,          -- the date the jap is for
  chosen_time    time not null,
  received_at    timestamptz not null default now()   -- set by the database
);

-- Fast lookup for "how many submissions has this person made for this
-- timeline on this date?" (the daily limit check).
create index submissions_daily_limit_idx
  on public.submissions (user_id, timeline_id, chosen_date);

-- Everything of one timeline (progress, entries, archiving).
create index submissions_timeline_idx on public.submissions (timeline_id);


-- ---------------------------------------------------------------------
-- 9. submission_lines — the facts: one row per type in a submission
-- ---------------------------------------------------------------------
create table public.submission_lines (
  submission_line_id  uuid primary key default gen_random_uuid(),
  submission_id       uuid not null
    references public.submissions (submission_id) on delete cascade,
  entry_type_id       uuid not null references public.entry_types (entry_type_id),
  count               bigint not null
    check (count > 0),                    -- whole numbers above 0 only
  detail              text
    check (detail is null or length(detail) <= 500),
  points_at_submit    numeric(14, 2) not null
    check (points_at_submit >= 0),

  -- Each type appears at most once in a submission.
  constraint submission_lines_one_per_type
    unique (submission_id, entry_type_id)
);

create index submission_lines_submission_idx on public.submission_lines (submission_id);


-- ---------------------------------------------------------------------
-- 10. event_log — every action, in order
-- ---------------------------------------------------------------------
create table public.event_log (
  event_id       uuid primary key default gen_random_uuid(),
  session_id     uuid references public.sessions (session_id),  -- empty before login
  seq            integer
    check (seq is null or seq >= 1),                               -- order within a session
  occurred_at    timestamptz not null default now(),
  user_id        uuid references public.users (user_id),       -- for events before login
  source         text not null
    check (source in ('browser', 'server')),
  event_type     text not null,
  target         text,
  payload        jsonb,
  outcome        text not null
    check (outcome in ('ok', 'rejected', 'error')),
  error_code     text,
  error_message  text,

  -- No two events share a position inside one session.
  constraint event_log_seq_unique_per_session
    unique (session_id, seq)
);

create index event_log_occurred_idx on public.event_log (occurred_at);
create index event_log_user_idx     on public.event_log (user_id);


-- ---------------------------------------------------------------------
-- 11. enrollments — who joined which timeline (took the pledge)
-- ---------------------------------------------------------------------
create table public.enrollments (
  user_id          uuid not null references public.users (user_id),
  timeline_id      uuid not null references public.timelines (timeline_id),
  pledged_at       timestamptz not null default now(),   -- took the pledge
  proof_notice_at  timestamptz not null default now(),   -- acknowledged the proof notice
  primary key (user_id, timeline_id)
);
create index enrollments_timeline_idx on public.enrollments (timeline_id);


-- ---------------------------------------------------------------------
-- 12. app_settings — a few settings for everyone (the default background)
-- ---------------------------------------------------------------------
create table public.app_settings (
  setting_key    text primary key,
  setting_value  jsonb not null,
  updated_at     timestamptz not null default now(),
  updated_by     uuid references public.users (user_id)
);


-- ---------------------------------------------------------------------
-- Lockdown: the browser can reach no table directly.
-- (RLS is also switched on automatically by the project setting;
--  writing it here keeps the file complete on its own.)
-- ---------------------------------------------------------------------
alter table public.users            enable row level security;
alter table public.categories       enable row level security;
alter table public.titles           enable row level security;
alter table public.timelines        enable row level security;
alter table public.entry_types      enable row level security;
alter table public.timeline_points  enable row level security;
alter table public.sessions         enable row level security;
alter table public.submissions      enable row level security;
alter table public.submission_lines enable row level security;
alter table public.event_log        enable row level security;
alter table public.enrollments      enable row level security;
alter table public.app_settings     enable row level security;

revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
