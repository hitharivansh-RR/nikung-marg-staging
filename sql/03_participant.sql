-- =====================================================================
-- 03_participant.sql  —  What a signed-in sadhak can see and do
--
--   get_home               name, status, and every task with my progress
--   get_task_options       entry types, points, and the allowed date window
--   submit                 the jap entry itself, with every check
--   get_history            my past submissions for one task, newest first
--   get_preferences        background, profile details, greeting
--   set_background         the picture behind their page
--   save_profile           WhatsApp group and name (first step)
--   list_joinable, enroll  choosing a task, the pledge
--   save_greeting          their own jaikara on the home screen
--   get_default_background the head admin's default (no sign-in needed)
--
-- "Today" is always worked out in IST on the server.
-- Points shown to the user are always calculated here, never trusted
-- from the browser.
-- =====================================================================


-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------

-- The current moment and date in IST.
create or replace function private.ist_now()
returns timestamp
language sql
stable
set search_path = ''
as $$
  select (now() at time zone 'Asia/Kolkata');
$$;

create or replace function private.ist_today()
returns date
language sql
stable
set search_path = ''
as $$
  select (now() at time zone 'Asia/Kolkata')::date;
$$;

-- The dates a person may pick for a timeline today (M10):
--   back-dating off:            today only
--   back-dating on, no lock:    start_date to today
--   back-dating on, lock date L (column lock_date):
--     until L has passed (today <= L):  start_date to today
--     once L has passed  (today >  L):  L + 1 day to today
--     — entries up to and including L are then locked for good.
--   latest is always today or end_date, whichever is earlier (never future).
-- If latest < earliest, nothing can be entered right now (before start,
-- or after end).
create or replace function private.date_window(p_timeline public.timelines)
returns table (min_date date, max_date date)
language sql
stable
set search_path = ''
as $$
  select
    greatest(
      p_timeline.start_date,
      case
        when not p_timeline.backdate_entry_allowed then private.ist_today()
        when p_timeline.lock_date is null
          or private.ist_today() <= p_timeline.lock_date then p_timeline.start_date
        else p_timeline.lock_date + 1
      end),
    least(private.ist_today(), p_timeline.end_date);
$$;

-- A person's total points for a timeline.
-- recalc_on_change = true:  today's points_per_unit × count
--                           (falls back to the snapshot if a type was
--                            removed from the timeline)
-- recalc_on_change = false: the points saved at submit time
create or replace function private.user_timeline_total(p_user_id uuid, p_timeline_id uuid)
returns numeric
language sql
stable
set search_path = ''
as $$
  select coalesce(sum(
           case when t.recalc_on_change
                then coalesce(tp.points_per_unit * l.count, l.points_at_submit)
                else l.points_at_submit
           end), 0)
    from public.submissions s
    join public.timelines t        on t.timeline_id = s.timeline_id
    join public.submission_lines l on l.submission_id = s.submission_id
    left join public.timeline_points tp
           on tp.timeline_id = s.timeline_id and tp.entry_type_id = l.entry_type_id
   where s.user_id = p_user_id
     and s.timeline_id = p_timeline_id;
$$;

-- The same, for one entry date only (today's points on the home screen).
create or replace function private.user_timeline_day_total(
  p_user_id uuid, p_timeline_id uuid, p_date date)
returns numeric
language sql
stable
set search_path = ''
as $$
  select coalesce(sum(
           case when t.recalc_on_change
                then coalesce(tp.points_per_unit * l.count, l.points_at_submit)
                else l.points_at_submit
           end), 0)
    from public.submissions s
    join public.timelines t        on t.timeline_id = s.timeline_id
    join public.submission_lines l on l.submission_id = s.submission_id
    left join public.timeline_points tp
           on tp.timeline_id = s.timeline_id and tp.entry_type_id = l.entry_type_id
   where s.user_id = p_user_id
     and s.timeline_id = p_timeline_id
     and s.chosen_date = p_date;
$$;


-- =====================================================================
-- PUBLIC FUNCTIONS
-- =====================================================================

-- ---------------------------------------------------------------------
-- get_home: section 1 — who I am, my status, my tasks and progress.
-- Lists the tasks I have joined, plus any past task I submitted to.
-- ---------------------------------------------------------------------
create or replace function public.get_home(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_user    public.users;
  v_today   date := private.ist_today();
  v_tasks   jsonb;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  select u.* into v_user from public.users u where u.user_id = v_session.user_id;

  select coalesce(jsonb_agg(task order by (task->>'open_for_entry')::boolean desc,
                                          task->>'start_date' desc), '[]'::jsonb)
    into v_tasks
    from (
      select jsonb_build_object(
               'timeline_id',    t.timeline_id,
               'category_name',  c.category_name,
               'title_name',     ti.title_name,
               'start_date',     t.start_date,
               'end_date',       t.end_date,
               'open_for_entry', v_today between t.start_date and t.end_date,
               'target_points',  t.target_points,
               'total_points',   tot.total,
               'today_points',   private.user_timeline_day_total(v_user.user_id, t.timeline_id, v_today),
               'points_left',    greatest(t.target_points - tot.total, 0)
             ) as task
        from public.timelines t
        join public.titles ti     on ti.title_id = t.title_id
        join public.categories c  on c.category_id = ti.category_id
        cross join lateral (select private.user_timeline_total(v_user.user_id, t.timeline_id) as total) tot
       -- Tasks I have joined (enrollments), plus any
       -- earlier task I submitted to.
       where exists (select 1 from public.enrollments en
                      where en.user_id = v_user.user_id and en.timeline_id = t.timeline_id)
          or exists (select 1 from public.submissions s
                      where s.user_id = v_user.user_id and s.timeline_id = t.timeline_id)
    ) x;

  perform private.log_event(v_session.session_id, v_user.user_id, 'server',
    'view_home', null, null, 'ok');

  return private.result(true, 'home', 'OK', jsonb_build_object(
    'user_name', v_user.user_name,
    'status',    v_user.status,
    'role',      v_user.role,
    'today',     v_today,
    'tasks',     v_tasks));
end;
$$;


-- ---------------------------------------------------------------------
-- get_task_options: what the submission screen needs for one task.
-- The date window feeds the date picker (M20 layers 1 and 2).
-- ---------------------------------------------------------------------
create or replace function public.get_task_options(p_token text, p_timeline_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session  public.sessions;
  v_timeline public.timelines;
  v_window   record;
  v_types    jsonb;
  v_used     integer;
  v_by_date  jsonb;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  select t.* into v_timeline from public.timelines t where t.timeline_id = p_timeline_id;
  if not found then
    return private.result(false, 'timeline_not_found', 'This task could not be found.');
  end if;

  select * into v_window from private.date_window(v_timeline);

  select coalesce(jsonb_agg(jsonb_build_object(
           'entry_type_id',   e.entry_type_id,
           'entry_type_name', e.entry_type_name,
           'points_per_unit', tp.points_per_unit)
           order by e.entry_type_name), '[]'::jsonb)
    into v_types
    from public.timeline_points tp
    join public.entry_types e on e.entry_type_id = tp.entry_type_id
   where tp.timeline_id = p_timeline_id;

  select count(*) into v_used
    from public.submissions s
   where s.user_id = v_session.user_id
     and s.timeline_id = p_timeline_id
     and s.chosen_date = private.ist_today();

  -- How many submissions I already have on each date I may still pick,
  -- so the page can grey out Submit for a date that is full.
  select coalesce(jsonb_object_agg(d.chosen_date::text, d.n), '{}'::jsonb)
    into v_by_date
    from (select s.chosen_date, count(*) as n
            from public.submissions s
           where s.user_id = v_session.user_id
             and s.timeline_id = p_timeline_id
             and s.chosen_date between v_window.min_date and v_window.max_date
           group by s.chosen_date) d;

  return private.result(true, 'task_options', 'OK', jsonb_build_object(
    'used_by_date',             v_by_date,
    'timeline_id',              p_timeline_id,
    'entry_types',              v_types,
    'min_date',                 v_window.min_date,
    'max_date',                 v_window.max_date,
    'can_enter',                v_window.max_date >= v_window.min_date,
    'max_submissions_per_day',  v_timeline.max_submissions_per_day,
    'submissions_used_today',   v_used));
end;
$$;


-- ---------------------------------------------------------------------
-- submit: save one submission with its lines.
-- p_lines: [ { "entry_type_id": "<uuid>", "count": 1000, "detail": "..." }, … ]
--
-- Checks, in order (the first that fails stops everything):
--   1. signed in, status pending/approved          (require_session)
--   2. task exists, and I have joined it (took the pledge)
--   3. date inside the window (IST), date+time not in the future
--   4. 1 to 20 lines; each type allowed for this task, no type twice,
--      count a whole number above 0, note ≤ 500 characters
--   5. daily limit for that entry date not reached
-- Then: points calculated here, submission + lines saved together.
-- ---------------------------------------------------------------------
create or replace function public.submit(
  p_token        text,
  p_timeline_id  uuid,
  p_chosen_date  date,
  p_chosen_time  time,
  p_lines        jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session       public.sessions;
  v_timeline      public.timelines;
  v_window        record;
  v_line          jsonb;
  v_type_id       uuid;
  v_count_text    text;
  v_count         bigint;
  v_points        numeric;
  v_seen          uuid[] := '{}';
  v_clean         jsonb := '[]'::jsonb;
  v_used          integer;
  v_submission_id uuid;
  v_sub_points    numeric := 0;
  v_total         numeric;
  v_payload       jsonb;

  -- One place to log and return a rejection.
  v_code    text;
  v_message text;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  v_payload := jsonb_build_object(
    'timeline_id', p_timeline_id, 'chosen_date', p_chosen_date,
    'chosen_time', p_chosen_time, 'lines', p_lines);

  -- Lock this user's row so two submits at the same moment (two phones)
  -- are handled one after the other and can't both slip past the limit.
  perform 1 from public.users u where u.user_id = v_session.user_id for update;

  <<checks>>
  begin
    -- 2. task exists
    select t.* into v_timeline from public.timelines t where t.timeline_id = p_timeline_id;
    if not found then
      v_code := 'timeline_not_found'; v_message := 'This task could not be found.';
      exit checks;
    end if;

    -- 2b. joined this task (took the pledge)
    if not exists (select 1 from public.enrollments en
                    where en.user_id = v_session.user_id and en.timeline_id = p_timeline_id) then
      v_code := 'not_enrolled'; v_message := 'Please join this task (and take the pledge) before entering jap.';
      exit checks;
    end if;

    -- 3. date window and no future
    select * into v_window from private.date_window(v_timeline);
    if p_chosen_date is null or p_chosen_time is null then
      v_code := 'date_required'; v_message := 'Please pick a date and time.';
      exit checks;
    end if;
    if p_chosen_date < v_window.min_date or p_chosen_date > v_window.max_date then
      v_code := 'date_outside_window';
      v_message := case
        when v_window.max_date < v_window.min_date
          then 'This task is not open for entries right now.'
        else 'You can pick ' || to_char(v_window.min_date, 'DD Mon YYYY')
             || ' to ' || to_char(v_window.max_date, 'DD Mon YYYY') || ' for this task.'
      end;
      exit checks;
    end if;
    if (p_chosen_date + p_chosen_time) > private.ist_now() then
      v_code := 'future_datetime'; v_message := 'The date and time cannot be in the future.';
      exit checks;
    end if;

    -- 4. lines
    if jsonb_typeof(p_lines) is distinct from 'array'
       or jsonb_array_length(p_lines) not between 1 and 20 then
      v_code := 'no_lines'; v_message := 'Please add at least one jap entry.';
      exit checks;
    end if;

    for v_line in select * from jsonb_array_elements(p_lines) loop
      if coalesce(v_line->>'entry_type_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        v_code := 'invalid_line'; v_message := 'One of the entries is not valid.';
        exit checks;
      end if;
      v_type_id := (v_line->>'entry_type_id')::uuid;

      if v_type_id = any (v_seen) then
        v_code := 'duplicate_type'; v_message := 'Each jap type can appear only once per submission.';
        exit checks;
      end if;
      v_seen := v_seen || v_type_id;

      select tp.points_per_unit into v_points
        from public.timeline_points tp
       where tp.timeline_id = p_timeline_id and tp.entry_type_id = v_type_id;
      if not found then
        v_code := 'type_not_allowed'; v_message := 'One of the jap types is not part of this task.';
        exit checks;
      end if;

      -- Whole number above 0, up to 12 digits. Commas are removed by the page.
      v_count_text := v_line->>'count';
      if coalesce(v_count_text, '') !~ '^[0-9]{1,12}$' or v_count_text::bigint <= 0 then
        v_code := 'count_invalid'; v_message := 'Each count must be a whole number above 0.';
        exit checks;
      end if;
      v_count := v_count_text::bigint;

      if length(coalesce(v_line->>'detail', '')) > 500 then
        v_code := 'detail_too_long'; v_message := 'Notes can be at most 500 characters.';
        exit checks;
      end if;

      v_clean := v_clean || jsonb_build_object(
        'entry_type_id', v_type_id,
        'count',         v_count,
        'detail',        nullif(trim(coalesce(v_line->>'detail', '')), ''),
        'points',        v_count * v_points);
    end loop;

    -- 5. daily limit for the chosen entry date
    select count(*) into v_used
      from public.submissions s
     where s.user_id = v_session.user_id
       and s.timeline_id = p_timeline_id
       and s.chosen_date = p_chosen_date;
    if v_used >= v_timeline.max_submissions_per_day then
      v_code := 'daily_limit_reached';
      v_message := 'You have already made ' || v_used || ' submission(s) for '
                   || to_char(p_chosen_date, 'DD Mon YYYY') || ', the limit for this task.';
      exit checks;
    end if;
  end checks;

  if v_code is not null then
    perform private.log_event(v_session.session_id, v_session.user_id, 'server',
      'submit', null, v_payload, 'rejected', v_code, v_message);
    return private.result(false, v_code, v_message);
  end if;

  -- All checks passed: save submission and lines together.
  insert into public.submissions (user_id, timeline_id, chosen_date, chosen_time)
  values (v_session.user_id, p_timeline_id, p_chosen_date, p_chosen_time)
  returning submission_id into v_submission_id;

  for v_line in select * from jsonb_array_elements(v_clean) loop
    insert into public.submission_lines
      (submission_id, entry_type_id, count, detail, points_at_submit)
    values
      (v_submission_id, (v_line->>'entry_type_id')::uuid, (v_line->>'count')::bigint,
       v_line->>'detail', (v_line->>'points')::numeric);
    v_sub_points := v_sub_points + (v_line->>'points')::numeric;
  end loop;

  v_total := private.user_timeline_total(v_session.user_id, p_timeline_id);

  perform private.log_event(v_session.session_id, v_session.user_id, 'server',
    'submit', v_submission_id::text,
    v_payload || jsonb_build_object('submission_points', v_sub_points), 'ok');

  return private.result(true, 'submitted', 'Your jap has been recorded.', jsonb_build_object(
    'submission_id',     v_submission_id,
    'submission_points', v_sub_points,
    'total_points',      v_total,
    'target_points',     v_timeline.target_points,
    'points_left',       greatest(v_timeline.target_points - v_total, 0)));
end;
$$;


-- ---------------------------------------------------------------------
-- get_history: my submissions for one task, newest first (M25).
-- Each submission carries its lines, for the collapsible list.
-- ---------------------------------------------------------------------
create or replace function public.get_history(p_token text, p_timeline_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_items   jsonb;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  select coalesce(jsonb_agg(item order by item->>'chosen_date' desc,
                                          item->>'chosen_time' desc), '[]'::jsonb)
    into v_items
    from (
      select jsonb_build_object(
               'submission_id', s.submission_id,
               'chosen_date',   s.chosen_date,
               'chosen_time',   s.chosen_time,
               'received_at',   s.received_at,
               'lines', (
                 select coalesce(jsonb_agg(jsonb_build_object(
                          'entry_type_name',  e.entry_type_name,
                          'count',            l.count,
                          'detail',           l.detail,
                          'points_at_submit', l.points_at_submit)
                          order by e.entry_type_name), '[]'::jsonb)
                   from public.submission_lines l
                   join public.entry_types e on e.entry_type_id = l.entry_type_id
                  where l.submission_id = s.submission_id)
             ) as item
        from public.submissions s
       where s.user_id = v_session.user_id          -- only my own rows
         and s.timeline_id = p_timeline_id
    ) x;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server',
    'view_history', p_timeline_id::text, null, 'ok');

  return private.result(true, 'history', 'OK', jsonb_build_object('submissions', v_items));
end;
$$;


-- ---------------------------------------------------------------------
-- set_background: the Nikunj background a sadhak picked
-- It loads automatically on any phone they sign in from. The most
-- recently chosen goes to the front of their list. Stored inside
-- users.profile (no table of its own):
--   profile.background          the current background id
--   profile.recent_backgrounds  ids, most recent first (up to 30)
-- The list of backgrounds itself lives with the page (js/backgrounds.js),
-- so here we only check the id's shape, not that it exists.
-- ---------------------------------------------------------------------
create or replace function public.set_background(p_token text, p_background_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_recent  jsonb;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  if coalesce(p_background_id, '') !~ '^[a-z0-9-]{1,40}$' then
    return private.result(false, 'invalid_input', 'Unknown background.');
  end if;

  -- New choice first, then the earlier ones without it, at most 30.
  select coalesce(jsonb_agg(x.id order by x.ord), '[]'::jsonb) into v_recent
    from (
      select p_background_id as id, 0 as ord
      union all
      select e.value, e.ordinality
        from public.users u,
             jsonb_array_elements_text(coalesce(u.profile->'recent_backgrounds', '[]'::jsonb))
               with ordinality as e(value, ordinality)
       where u.user_id = v_session.user_id
         and e.value <> p_background_id
       order by ord
       limit 30
    ) x;

  update public.users
     set profile = profile
                   || jsonb_build_object('background', p_background_id,
                                         'recent_backgrounds', v_recent)
   where user_id = v_session.user_id;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server',
    'set_background', p_background_id, null, 'ok');

  return private.result(true, 'saved', 'Saved.', jsonb_build_object(
    'background', p_background_id, 'recent_backgrounds', v_recent));
end;
$$;


-- ---------------------------------------------------------------------
-- First steps: profile details, joining a task, the pledge
-- After the first sign-in a sadhak (1) gives a few profile details,
-- (2) chooses their place (background), (3) chooses a task and a
-- timeline to take part in, takes the pledge, and acknowledges that
-- admins may ask for proof on WhatsApp. Only then can they enter jap:
-- submit() refuses entries for a timeline the person hasn't joined.
-- Profile details live in users.profile; joining is a row in
-- public.enrollments (01_tables.sql).
-- ---------------------------------------------------------------------
-- get_preferences: background, recent backgrounds, profile details and
-- greeting, so the page knows which first-time steps are still missing.
create or replace function public.get_preferences(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_profile jsonb;
  v_joined  integer;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  select u.profile into v_profile from public.users u where u.user_id = v_session.user_id;

  select count(*) into v_joined
    from public.enrollments en
    join public.timelines t on t.timeline_id = en.timeline_id
   where en.user_id = v_session.user_id
     and t.end_date >= private.ist_today();

  return private.result(true, 'preferences', 'OK', jsonb_build_object(
    'background',         v_profile->>'background',
    'recent_backgrounds', coalesce(v_profile->'recent_backgrounds', '[]'::jsonb),
    'whatsapp_group',     v_profile->>'whatsapp_group',
    'whatsapp_name',      v_profile->>'whatsapp_name',
    'greeting',           v_profile->>'greeting',
    'profile_complete',   coalesce(v_profile->>'whatsapp_group', '') <> ''
                          and coalesce(v_profile->>'whatsapp_name', '') <> '',
    'active_tasks',       v_joined));
end;
$$;

create or replace function public.save_profile(p_token text, p_whatsapp_group text, p_whatsapp_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_group   text := trim(coalesce(p_whatsapp_group, ''));
  v_name    text := trim(coalesce(p_whatsapp_name, ''));
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  if length(v_group) not between 1 and 100 or length(v_name) not between 1 and 100 then
    return private.result(false, 'invalid_input', 'Please fill in both, up to 100 characters each.');
  end if;

  update public.users
     set profile = profile || jsonb_build_object('whatsapp_group', v_group, 'whatsapp_name', v_name)
   where user_id = v_session.user_id;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'save_profile', null,
    jsonb_build_object('whatsapp_group', v_group, 'whatsapp_name', v_name), 'ok');
  return private.result(true, 'saved', 'Saved.');
end;
$$;

-- Every task that can still be joined (its timeline hasn't ended),
-- with its jap types and points, and whether I've already joined.
create or replace function public.list_joinable(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_items   jsonb;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  select coalesce(jsonb_agg(x.item order by x.category_name, x.title_name, x.start_date), '[]'::jsonb)
    into v_items
    from (
      select c.category_name, ti.title_name, t.start_date,
             jsonb_build_object(
               'timeline_id',   t.timeline_id,
               'category_name', c.category_name,
               'title_id',      ti.title_id,
               'title_name',    ti.title_name,
               'start_date',    t.start_date,
               'end_date',      t.end_date,
               'target_points', t.target_points,
               'max_submissions_per_day', t.max_submissions_per_day,
               'joined',        exists (select 1 from public.enrollments en
                                         where en.user_id = v_session.user_id and en.timeline_id = t.timeline_id),
               'entry_types',   (select coalesce(jsonb_agg(jsonb_build_object(
                                          'entry_type_name', e.entry_type_name,
                                          'points_per_unit', tp.points_per_unit)
                                          order by e.entry_type_name), '[]'::jsonb)
                                   from public.timeline_points tp
                                   join public.entry_types e on e.entry_type_id = tp.entry_type_id
                                  where tp.timeline_id = t.timeline_id)
             ) as item
        from public.timelines t
        join public.titles ti    on ti.title_id = t.title_id
        join public.categories c on c.category_id = ti.category_id
       where t.end_date >= private.ist_today()
    ) x;

  return private.result(true, 'joinable', 'OK', jsonb_build_object('timelines', v_items));
end;
$$;

-- Join a timeline. The pledge and the proof notice must both be accepted.
create or replace function public.enroll(p_token text, p_timeline_id uuid, p_pledge boolean, p_proof_notice boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session  public.sessions;
  v_timeline public.timelines;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  select t.* into v_timeline from public.timelines t where t.timeline_id = p_timeline_id;
  if not found or v_timeline.end_date < private.ist_today() then
    return private.result(false, 'not_joinable', 'This task can no longer be joined.');
  end if;

  if not coalesce(p_pledge, false) or not coalesce(p_proof_notice, false) then
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'enroll',
      p_timeline_id::text, null, 'rejected', 'pledge_required', 'Pledge or proof notice not accepted');
    return private.result(false, 'pledge_required', 'Please accept the pledge and the proof notice to join.');
  end if;

  insert into public.enrollments (user_id, timeline_id)
  values (v_session.user_id, p_timeline_id)
  on conflict (user_id, timeline_id) do nothing;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'enroll',
    p_timeline_id::text, jsonb_build_object('pledge', true, 'proof_notice', true), 'ok');
  return private.result(true, 'joined', 'You have joined this task.');
end;
$$;


-- ---------------------------------------------------------------------
-- save_greeting: each sadhak's own jaikara
--
-- The greeting at the top of the home screen ("Jai Jai Shri Hit
-- Harivansh Ravi ji") can be changed by the person to whatever they
-- like (Hindi, emoji, anything), up to 80 characters. Only the latest
-- saved text is kept: each save replaces it, and the log records that it
-- was changed, not the words. Empty goes back to the default, which the
-- page builds from the first word of their name.
-- ---------------------------------------------------------------------
create or replace function public.save_greeting(p_token text, p_greeting text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session  public.sessions;
  v_greeting text := nullif(btrim(regexp_replace(coalesce(p_greeting, ''), '\s+', ' ', 'g')), '');
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;
  if length(v_greeting) > 80 then
    return private.result(false, 'invalid_input', 'Please keep the greeting to 80 characters.');
  end if;

  update public.users u
     set profile = case when v_greeting is null then u.profile - 'greeting'
                        else u.profile || jsonb_build_object('greeting', v_greeting) end
   where u.user_id = v_session.user_id;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'save_greeting', null,
    jsonb_build_object('to_default', v_greeting is null), 'ok');
  return private.result(true, 'saved', 'Saved.', jsonb_build_object('greeting', v_greeting));
end;
$$;


-- get_default_background: the default, for the sign-in screens and for
-- anyone who hasn't picked their own. Needs no sign-in: it only names a
-- picture.
create or replace function public.get_default_background()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select private.result(true, 'default_background', 'OK', jsonb_build_object(
    'background', (select s.setting_value->>'id' from public.app_settings s
                    where s.setting_key = 'default_background')));
$$;


-- ---------------------------------------------------------------------
-- Permissions
-- ---------------------------------------------------------------------
revoke execute on all functions in schema public  from public, anon, authenticated;
revoke execute on all functions in schema private from public, anon, authenticated;

-- Re-grant the doors from 02_auth.sql (the revoke above covers them too).
grant execute on function public.gate_check(text)                         to anon, authenticated;
grant execute on function public.sign_up(text, text, text)                to anon, authenticated;
grant execute on function public.sign_in(text, text, text)                to anon, authenticated;
grant execute on function public.sign_out(text)                           to anon, authenticated;
grant execute on function public.log_events(text, jsonb)                  to anon, authenticated;

grant execute on function public.get_home(text)                           to anon, authenticated;
grant execute on function public.get_task_options(text, uuid)             to anon, authenticated;
grant execute on function public.submit(text, uuid, date, time, jsonb)    to anon, authenticated;
grant execute on function public.get_history(text, uuid)                  to anon, authenticated;
grant execute on function public.get_preferences(text)                    to anon, authenticated;
grant execute on function public.set_background(text, text)               to anon, authenticated;
grant execute on function public.save_profile(text, text, text)           to anon, authenticated;
grant execute on function public.list_joinable(text)                      to anon, authenticated;
grant execute on function public.enroll(text, uuid, boolean, boolean)     to anon, authenticated;
grant execute on function public.save_greeting(text, text)                to anon, authenticated;
grant execute on function public.get_default_background()                 to anon, authenticated;
