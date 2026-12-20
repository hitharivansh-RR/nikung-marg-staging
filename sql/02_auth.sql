-- =====================================================================
-- 02_auth.sql  —  Gate, sign-up, sign-in, sessions, logging
--
-- Two areas:
--   private.*  helpers and secrets. NOT reachable from the browser
--              (the Data API only exposes the `public` schema).
--   public.*   the only doors the page may call. Each one checks
--              everything itself and writes what happened to event_log.
--
-- Every public function:
--   * is SECURITY DEFINER: it runs with the owner's rights, so it can
--     read the locked tables; the browser cannot.
--   * sets search_path to '' so every name is written in full
--     (public.users, extensions.crypt). That stops anyone tricking the
--     function into using a look-alike table or function.
--   * returns JSON { ok, code, message, data } instead of throwing an
--     error for expected failures. A thrown error would undo the whole
--     call, including the event_log row and the failed-try counter.
-- =====================================================================


-- pgcrypto gives us random bytes and hashing. On Supabase it already
-- lives in the `extensions` schema; this line does nothing if so.
create extension if not exists pgcrypto with schema extensions;

create schema if not exists private;
revoke all on schema private from public;


-- ---------------------------------------------------------------------
-- Secrets: gate passphrase and admin password, stored only as hashes
-- ---------------------------------------------------------------------
create table if not exists private.app_secrets (
  secret_name  text primary key,
  salt         text not null,
  secret_hash  text not null,
  updated_at   timestamptz not null default now()
);
alter table private.app_secrets enable row level security;

-- "Hit Harivansh", "hit  harivansh " and "HIT HARIVANSH" are treated as
-- the same phrase: lowercase, single spaces, no spaces at the ends.
create or replace function private.normalize_phrase(p_value text)
returns text
language sql
immutable
set search_path = ''
as $$
  select lower(regexp_replace(trim(coalesce(p_value, '')), '\s+', ' ', 'g'));
$$;

-- Run by the project owner in the SQL Editor to set or change a secret.
-- A long passphrase is already hard to guess, so a fast hash (SHA-256)
-- with a random salt is enough, and keeps each gate check cheap.
create or replace function private.set_secret(p_name text, p_value text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_salt text := encode(extensions.gen_random_bytes(16), 'hex');
begin
  if length(private.normalize_phrase(p_value)) < 8 then
    raise exception 'Secret must be at least 8 characters';
  end if;

  insert into private.app_secrets (secret_name, salt, secret_hash, updated_at)
  values (
    p_name,
    v_salt,
    encode(extensions.digest(v_salt || private.normalize_phrase(p_value), 'sha256'), 'hex'),
    now()
  )
  on conflict (secret_name) do update
    set salt = excluded.salt,
        secret_hash = excluded.secret_hash,
        updated_at = now();
end;
$$;

create or replace function private.check_secret(p_name text, p_value text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select s.secret_hash = encode(extensions.digest(s.salt || private.normalize_phrase(p_value), 'sha256'), 'hex')
       from private.app_secrets s
      where s.secret_name = p_name),
    false);
$$;


-- ---------------------------------------------------------------------
-- Small helpers
-- ---------------------------------------------------------------------

-- The one shape every public function returns.
create or replace function private.result(
  p_ok boolean, p_code text, p_message text, p_data jsonb default '{}'::jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('ok', p_ok, 'code', p_code, 'message', p_message, 'data', p_data);
$$;

-- Writes one event. Inside a session, seq is the next number in order.
create or replace function private.log_event(
  p_session_id     uuid,
  p_user_id        uuid,
  p_source         text,
  p_event_type     text,
  p_target         text,
  p_payload        jsonb,
  p_outcome        text,
  p_error_code     text default null,
  p_error_message  text default null)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_seq integer;
begin
  if p_session_id is not null then
    select coalesce(max(e.seq), 0) + 1 into v_seq
      from public.event_log e
     where e.session_id = p_session_id;
  end if;

  insert into public.event_log
    (session_id, seq, user_id, source, event_type, target, payload,
     outcome, error_code, error_message)
  values
    (p_session_id, v_seq, p_user_id, p_source, p_event_type, p_target, p_payload,
     p_outcome, p_error_code, p_error_message);
end;
$$;

-- Makes a 6-character PIN from digits and capitals, leaving out the
-- look-alikes 0, O, 1 and I (32 characters, so about 1 billion PINs).
-- A PIN only works together with its own email, so two people sharing
-- one (about a 1-in-a-billion chance per pair) changes nothing. There is
-- deliberately no check against everyone else's PIN: PINs are hashed
-- with bcrypt (slow on purpose), so such a check costs one slow
-- comparison per user, and with a few hundred sadhaks it would pass the
-- Data API's 3-second limit and sign-up would stop working.
create or replace function private.generate_pin()
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_alphabet constant text := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  v_bytes bytea := extensions.gen_random_bytes(6);
  v_pin   text := '';
  i       integer;
begin
  for i in 0..5 loop
    v_pin := v_pin || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
  end loop;
  return v_pin;
end;
$$;

-- Cleans up what a person typed or pasted: removes spaces and line
-- breaks, makes letters capital.
create or replace function private.clean_pin(p_pin text)
returns text
language sql
immutable
set search_path = ''
as $$
  select upper(regexp_replace(coalesce(p_pin, ''), '\s', '', 'g'));
$$;

-- Starts a session. The phone gets a random secret (token) once;
-- the database keeps only its SHA-256 hash.
create or replace function private.start_session(p_user_id uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_token      text := encode(extensions.gen_random_bytes(32), 'hex');
  v_session_id uuid;
begin
  insert into public.sessions (user_id, token_hash)
  values (p_user_id, encode(extensions.digest(v_token, 'sha256'), 'hex'))
  returning session_id into v_session_id;

  return jsonb_build_object('token', v_token, 'session_id', v_session_id);
end;
$$;

-- Every signed-in call starts here. Returns the session row if it is
-- open, not idle for 20+ minutes, and the user may still use the app.
-- Otherwise returns null (and closes an idle session as "timeout").
create or replace function private.require_session(p_token text)
returns public.sessions
language plpgsql
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_user    public.users;
begin
  select s.* into v_session
    from public.sessions s
   where s.token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex')
     for update;                                  -- one call at a time per session

  if not found or v_session.ended_at is not null then
    return null;
  end if;

  if v_session.last_activity_at < now() - interval '20 minutes' then
    update public.sessions
       set ended_at = now(), end_reason = 'timeout'
     where session_id = v_session.session_id;
    perform private.log_event(v_session.session_id, v_session.user_id, 'server',
      'logout', null, jsonb_build_object('reason', 'timeout'), 'ok');
    return null;
  end if;

  select u.* into v_user from public.users u where u.user_id = v_session.user_id;
  if coalesce(v_user.status, '') not in ('pending', 'approved') or v_user.locked then
    return null;
  end if;

  update public.sessions
     set last_activity_at = now()
   where session_id = v_session.session_id;

  return v_session;
end;
$$;


-- =====================================================================
-- PUBLIC FUNCTIONS — the only doors the page can use
-- =====================================================================

-- ---------------------------------------------------------------------
-- gate_check: does the passphrase open the doors?
-- The phrase itself is never logged.
-- ---------------------------------------------------------------------
create or replace function public.gate_check(p_passphrase text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.check_secret('gate_passphrase', p_passphrase) then
    perform private.log_event(null, null, 'server', 'gate_attempt', null, null, 'ok');
    return private.result(true, 'gate_open', 'Welcome.');
  end if;

  perform private.log_event(null, null, 'server', 'gate_attempt', null, null,
    'rejected', 'gate_denied', 'Wrong passphrase');
  return private.result(false, 'gate_denied', 'That phrase did not open the gate.');
end;
$$;


-- ---------------------------------------------------------------------
-- sign_up: email + name in, a new PIN out (shown once).
-- Allowed for a new email, or an existing email whose status is empty
-- (re-admitted). Then status becomes pending.
-- ---------------------------------------------------------------------
create or replace function public.sign_up(p_passphrase text, p_email text, p_user_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_name  text := trim(coalesce(p_user_name, ''));
  v_user  public.users;
  v_pin   text;
  v_hash  text;
begin
  if not private.check_secret('gate_passphrase', p_passphrase) then
    perform private.log_event(null, null, 'server', 'sign_up', null, null,
      'rejected', 'gate_denied', 'Wrong passphrase');
    return private.result(false, 'gate_denied', 'That phrase did not open the gate.');
  end if;

  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(v_name) not between 1 and 100 then
    perform private.log_event(null, null, 'server', 'sign_up', null,
      jsonb_build_object('email', v_email), 'rejected', 'invalid_input', 'Bad email or name');
    return private.result(false, 'invalid_input', 'Please check your email and name.');
  end if;

  select u.* into v_user from public.users u where u.email = v_email for update;

  -- Rejected or blocked: say nothing about why, so they don't just try
  -- another email to get around it.
  if found and v_user.status in ('rejected', 'blocked') then
    perform private.log_event(null, v_user.user_id, 'server', 'sign_up', null,
      jsonb_build_object('email', v_email, 'status', v_user.status),
      'rejected', 'account_unavailable', 'Sign-up by a rejected or blocked email');
    return private.result(false, 'account_unavailable',
      'Unable to perform this step, please contact your admin.');
  end if;

  if found and v_user.status is not null then
    perform private.log_event(null, v_user.user_id, 'server', 'sign_up', null,
      jsonb_build_object('email', v_email, 'status', v_user.status),
      'rejected', 'email_unavailable', 'Email already has a status');
    return private.result(false, 'email_unavailable',
      'This email can''t be used to sign up. Please contact your admin.');
  end if;

  v_pin  := private.generate_pin();
  v_hash := extensions.crypt(v_pin, extensions.gen_salt('bf', 8));

  if found then
    -- Re-admitted: same row, new PIN, back to pending.
    update public.users
       set pin_hash = v_hash, status = 'pending', user_name = v_name,
           failed_tries = 0, locked = false
     where user_id = v_user.user_id;
  else
    begin
      insert into public.users (email, user_name, pin_hash, status)
      values (v_email, v_name, v_hash, 'pending')
      returning * into v_user;
    exception when unique_violation then
      -- Someone signed up with the same email at the same moment.
      return private.result(false, 'email_unavailable',
        'This email can''t be used to sign up. Please contact your admin.');
    end;
  end if;

  perform private.log_event(null, v_user.user_id, 'server', 'sign_up', null,
    jsonb_build_object('email', v_email), 'ok');

  return private.result(true, 'signed_up',
    'Save this PIN somewhere safe. You will need it every time you come here.',
    jsonb_build_object('pin', v_pin));
end;
$$;


-- ---------------------------------------------------------------------
-- sign_in: passphrase + email + PIN in, a session token out.
-- One message for any wrong email/PIN/status, so the reply doesn't
-- reveal which part was wrong. 3 wrong PINs lock the account.
-- ---------------------------------------------------------------------
create or replace function public.sign_in(p_passphrase text, p_email text, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email   text := lower(trim(coalesce(p_email, '')));
  v_pin     text := private.clean_pin(p_pin);
  v_user    public.users;
  v_session jsonb;
  c_fail    constant text := 'Email or PIN is incorrect.';
  c_locked  constant text := 'Please reach out to your admin to get your account unlocked.';
  c_unavail constant text := 'Unable to perform this step, please contact the admin.';
  c_new_pin constant text := 'Please create a new PIN using the same name and email you used before.';
begin
  if not private.check_secret('gate_passphrase', p_passphrase) then
    perform private.log_event(null, null, 'server', 'sign_in', null, null,
      'rejected', 'gate_denied', 'Wrong passphrase');
    return private.result(false, 'gate_denied', 'That phrase did not open the gate.');
  end if;

  select u.* into v_user from public.users u where u.email = v_email for update;

  -- Status decides the answer before any PIN is checked, so these
  -- people get a clear message instead of trying PINs forever.
  if found and v_user.status in ('rejected', 'blocked') then
    perform private.log_event(null, v_user.user_id, 'server', 'sign_in', null,
      jsonb_build_object('email', v_email, 'status', v_user.status),
      'rejected', 'account_unavailable', 'Rejected or blocked account');
    return private.result(false, 'account_unavailable', c_unavail);
  end if;

  if found and v_user.status is null then
    perform private.log_event(null, v_user.user_id, 'server', 'sign_in', null,
      jsonb_build_object('email', v_email), 'rejected', 'needs_new_pin', 'No PIN: must sign up again');
    return private.result(false, 'needs_new_pin', c_new_pin);
  end if;

  if not found or v_user.pin_hash is null then
    perform private.log_event(null, v_user.user_id, 'server', 'sign_in', null,
      jsonb_build_object('email', v_email, 'status', v_user.status),
      'rejected', 'sign_in_failed', 'Unknown email');
    return private.result(false, 'sign_in_failed', c_fail);
  end if;

  if v_user.locked then
    perform private.log_event(null, v_user.user_id, 'server', 'sign_in', null,
      jsonb_build_object('email', v_email), 'rejected', 'account_locked', 'Account is locked');
    return private.result(false, 'account_locked', c_locked);
  end if;

  if extensions.crypt(v_pin, v_user.pin_hash) <> v_user.pin_hash then
    update public.users
       set failed_tries = failed_tries + 1,
           locked = (failed_tries + 1 >= 3)
     where user_id = v_user.user_id
    returning * into v_user;

    perform private.log_event(null, v_user.user_id, 'server', 'sign_in', null,
      jsonb_build_object('email', v_email, 'failed_tries', v_user.failed_tries),
      'rejected', case when v_user.locked then 'account_locked' else 'wrong_pin' end,
      'Wrong PIN');

    if v_user.locked then
      return private.result(false, 'account_locked', c_locked);
    end if;
    return private.result(false, 'sign_in_failed', c_fail);
  end if;

  update public.users set failed_tries = 0 where user_id = v_user.user_id;

  v_session := private.start_session(v_user.user_id);
  perform private.log_event((v_session->>'session_id')::uuid, v_user.user_id,
    'server', 'login', null, null, 'ok');

  return private.result(true, 'signed_in', 'Welcome.',
    jsonb_build_object(
      'token',     v_session->>'token',
      'user_name', v_user.user_name,
      'status',    v_user.status,
      'role',      v_user.role));
end;
$$;


-- ---------------------------------------------------------------------
-- sign_out: ends the session (reason: logout).
-- ---------------------------------------------------------------------
create or replace function public.sign_out(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(true, 'signed_out', 'Signed out.');
  end if;

  update public.sessions
     set ended_at = now(), end_reason = 'logout'
   where session_id = v_session.session_id;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server',
    'logout', null, jsonb_build_object('reason', 'logout'), 'ok');

  return private.result(true, 'signed_out', 'Signed out.');
end;
$$;


-- ---------------------------------------------------------------------
-- log_events: the page sends a batch of browser events (clicks,
-- selections, inline errors). Stored with source = 'browser'.
-- Limits stop anyone flooding the log: 50 events a call, short fields.
-- Each event: { "event_type": "...", "target": "...", "payload": {...},
--               "outcome": "ok" | "rejected" | "error" }
-- ---------------------------------------------------------------------
create or replace function public.log_events(p_token text, p_events jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_event   jsonb;
  v_outcome text;
  v_count   integer := 0;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return private.result(false, 'session_invalid', 'Please sign in again.');
  end if;

  if jsonb_typeof(p_events) <> 'array' or jsonb_array_length(p_events) > 50 then
    return private.result(false, 'invalid_input', 'Send up to 50 events as a list.');
  end if;

  for v_event in select * from jsonb_array_elements(p_events) loop
    v_outcome := coalesce(v_event->>'outcome', 'ok');
    if v_outcome not in ('ok', 'rejected', 'error') then
      v_outcome := 'ok';
    end if;

    perform private.log_event(
      v_session.session_id, v_session.user_id, 'browser',
      left(coalesce(v_event->>'event_type', 'unknown'), 50),
      left(v_event->>'target', 100),
      case when length(coalesce(v_event->'payload', 'null'::jsonb)::text) <= 2000
           then v_event->'payload' end,
      v_outcome,
      left(v_event->>'error_code', 50),
      left(v_event->>'error_message', 300));
    v_count := v_count + 1;
  end loop;

  return private.result(true, 'logged', 'Logged.', jsonb_build_object('count', v_count));
end;
$$;


-- ---------------------------------------------------------------------
-- Permissions: by default Postgres lets EVERYONE run a new function.
-- Take that away, then allow only the public doors, one by one.
-- ---------------------------------------------------------------------
revoke execute on all functions in schema public  from public, anon, authenticated;
revoke execute on all functions in schema private from public, anon, authenticated;

grant execute on function public.gate_check(text)              to anon, authenticated;
grant execute on function public.sign_up(text, text, text)     to anon, authenticated;
grant execute on function public.sign_in(text, text, text)     to anon, authenticated;
grant execute on function public.sign_out(text)                to anon, authenticated;
grant execute on function public.log_events(text, jsonb)       to anon, authenticated;
