-- =====================================================================
-- 05_jobs.sql  —  Things that happen on a clock, with no user action
--
--   job_purge_rejected     daily, 02:00 IST: rejected users whose
--                          15 days have passed lose their submissions
--                          and PIN, and become blocked (M24)
--   job_timeout_sessions   every 5 minutes: sessions idle for 20+
--                          minutes are closed and logged as timeout
--   trim_event_log         by hand only: removes old browser taps from
--                          the log when the database gets big
--
-- Scheduling uses pg_cron, Postgres's built-in scheduler.
-- On Supabase: Database → Extensions → enable "pg_cron" first,
-- or the `create extension` line below does it.
-- =====================================================================

create extension if not exists pg_cron;


-- ---------------------------------------------------------------------
-- Daily purge of rejected users (M24).
-- Checks status again at run time: if an admin re-approved someone or
-- cancelled the deletion, nothing is deleted.
-- ---------------------------------------------------------------------
create or replace function private.job_purge_rejected()
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_user     record;
  v_deleted  integer;
  v_done     integer := 0;
begin
  for v_user in
    select u.user_id, u.email
      from public.users u
     where u.status = 'rejected'
       and u.entries_delete_after is not null
       and u.entries_delete_after <= now()
     for update
  loop
    -- Lines go with their submissions (on delete cascade).
    with gone as (
      delete from public.submissions s where s.user_id = v_user.user_id returning 1
    )
    select count(*) into v_deleted from gone;

    update public.users
       set pin_hash = null,
           status = 'blocked',
           blocked_at = now(),
           blocked_by_user_id = null,          -- null = done by the system
           entries_delete_after = null,
           failed_tries = 0,
           locked = false
     where user_id = v_user.user_id;

    perform private.end_user_sessions(v_user.user_id);

    perform private.log_event(null, v_user.user_id, 'server', 'auto_delete', v_user.user_id::text,
      jsonb_build_object('email', v_user.email, 'submissions_deleted', v_deleted,
                         'new_status', 'blocked'), 'ok');
    v_done := v_done + 1;
  end loop;

  return v_done;
end;
$$;


-- ---------------------------------------------------------------------
-- Close idle sessions. require_session() already refuses an idle
-- session the moment it is used; this job makes sure sessions that
-- are simply abandoned also get an end time and a log entry.
-- ---------------------------------------------------------------------
create or replace function private.job_timeout_sessions()
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_session record;
  v_done    integer := 0;
begin
  for v_session in
    select s.session_id, s.user_id
      from public.sessions s
     where s.ended_at is null
       and s.last_activity_at < now() - interval '20 minutes'
     for update skip locked
  loop
    update public.sessions
       set ended_at = now(), end_reason = 'timeout'
     where session_id = v_session.session_id;

    perform private.log_event(v_session.session_id, v_session.user_id, 'server',
      'logout', null, jsonb_build_object('reason', 'timeout'), 'ok');
    v_done := v_done + 1;
  end loop;

  return v_done;
end;
$$;

-- ---------------------------------------------------------------------
-- Keeping the database small. The free plan allows 500 MB. Most of the
-- growth is event_log, and most of that is taps in the browser
-- (source = 'browser'). This removes only those taps, older than the
-- days given; sign-ins, entries and every admin action stay.
-- Not scheduled: run it by hand when Database → Usage shows the
-- database getting big, for example:
--   select private.trim_event_log(180);
-- ---------------------------------------------------------------------
create or replace function private.trim_event_log(p_keep_days integer default 180)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_done integer;
begin
  if p_keep_days is null or p_keep_days < 30 then
    raise exception 'Keep at least 30 days of taps.';
  end if;
  with gone as (
    delete from public.event_log e
     where e.source = 'browser'
       and e.occurred_at < now() - make_interval(days => p_keep_days)
    returning 1
  )
  select count(*) into v_done from gone;

  perform private.log_event(null, null, 'server', 'trim_event_log', null,
    jsonb_build_object('keep_days', p_keep_days, 'rows_deleted', v_done), 'ok');
  return v_done;
end;
$$;

revoke execute on function private.job_purge_rejected()   from public, anon, authenticated;
revoke execute on function private.job_timeout_sessions() from public, anon, authenticated;
revoke execute on function private.trim_event_log(integer) from public, anon, authenticated;


-- ---------------------------------------------------------------------
-- Schedules. pg_cron times are in UTC.
--   02:00 IST = 20:30 UTC the evening before.
-- Running this file again replaces the schedules instead of doubling
-- them, because each job has a fixed name.
-- ---------------------------------------------------------------------
select cron.schedule('purge-rejected-users', '30 20 * * *',
                     'select private.job_purge_rejected()');

select cron.schedule('timeout-idle-sessions', '*/5 * * * *',
                     'select private.job_timeout_sessions()');

-- To see the jobs:        select jobname, schedule, active from cron.job;
-- To see recent runs:     select * from cron.job_run_details order by start_time desc limit 20;
