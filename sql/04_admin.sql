-- =====================================================================
-- 04_admin.sql  —  Everything the admin page can do
--
-- Access: a separate admin password (secret 'admin_password') at
-- sign-in, then an admin session. Every admin function checks:
--   * the session is valid (same rules as users: 20 min idle)
--   * role is admin or head_admin, and status is approved
-- Some actions need the head admin (approving/blocking admins, and
-- archiving an ended task: download it all, then remove it).
-- Nobody can act on themselves or on the head admin from here;
-- the head admin role is changed only in Supabase (SQL Editor).
--
-- Every change writes to event_log with before/after values.
-- =====================================================================


-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------

-- Returns the admin's session if valid, else null.
-- p_need_head = true: only the head admin passes.
create or replace function private.require_admin(p_token text, p_need_head boolean default false)
returns public.sessions
language plpgsql
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_role    text;
  v_status  text;
begin
  v_session := private.require_session(p_token);
  if v_session is null then
    return null;
  end if;

  select u.role, u.status into v_role, v_status
    from public.users u where u.user_id = v_session.user_id;

  if v_status is distinct from 'approved'
     or v_role not in ('admin', 'head_admin')
     or (p_need_head and v_role <> 'head_admin') then
    return null;
  end if;

  return v_session;
end;
$$;

-- Ends every open session of a user (used when they are rejected or
-- blocked, so they are signed out everywhere at once).
create or replace function private.end_user_sessions(p_user_id uuid)
returns void
language sql
set search_path = ''
as $$
  update public.sessions
     set ended_at = now(), end_reason = 'logout'
   where user_id = p_user_id and ended_at is null;
$$;

-- Turns a database rule violation into a plain message for the admin.
create or replace function private.friendly_error(p_state text, p_constraint text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_constraint = 'timelines_no_overlap_per_title'
      then 'This timeline overlaps another timeline of the same title.'
    when p_constraint = 'timelines_dates_in_order'
      then 'End date must be on or after the start date.'
    when p_constraint = 'timelines_no_lock_date_when_backdate_off'
      then 'Turn back-dating on before setting a lock date.'
    when p_constraint = 'timelines_lock_date_inside_timeline'
      then 'The lock date must fall inside the timeline.'
    when p_state = '23505'
      then 'That name already exists.'
    when p_state = '23503'
      then 'This refers to something that does not exist, or is still in use.'
    when p_state = '23514'
      then 'A value is outside what is allowed (for example empty, too long, or not above 0).'
    else 'The change could not be saved.'
  end;
$$;


-- =====================================================================
-- ADMIN ACCESS
-- =====================================================================

-- ---------------------------------------------------------------------
-- admin_sign_up: on the admin link. Creates a pending admin; they see
-- nothing until the head admin approves them.
-- ---------------------------------------------------------------------
create or replace function public.admin_sign_up(p_admin_password text, p_email text, p_user_name text)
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
begin
  if not private.check_secret('admin_password', p_admin_password) then
    perform private.log_event(null, null, 'server', 'admin_sign_up', null, null,
      'rejected', 'admin_gate_denied', 'Wrong admin password');
    return private.result(false, 'admin_gate_denied', 'Wrong admin password.');
  end if;

  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(v_name) not between 1 and 100 then
    return private.result(false, 'invalid_input', 'Please check your email and name.');
  end if;

  select u.* into v_user from public.users u where u.email = v_email for update;
  -- A sadhak's email: admin access is given by the head admin, not here.
  if found and v_user.role = 'user' then
    perform private.log_event(null, v_user.user_id, 'server', 'admin_sign_up', null,
      jsonb_build_object('email', v_email), 'rejected', 'no_admin_access', 'Sadhak email on admin sign-up');
    return private.result(false, 'no_admin_access', 'Please contact admin directly for access to admin portal.');
  end if;
  if found then
    perform private.log_event(null, v_user.user_id, 'server', 'admin_sign_up', null,
      jsonb_build_object('email', v_email), 'rejected', 'email_unavailable', 'Email already exists');
    return private.result(false, 'email_unavailable',
      'This email already has an account. Ask the head admin to give it admin access.');
  end if;

  v_pin := private.generate_pin();
  begin
    insert into public.users (email, user_name, pin_hash, status, role)
    values (v_email, v_name, extensions.crypt(v_pin, extensions.gen_salt('bf', 8)), 'pending', 'admin')
    returning * into v_user;
  exception when unique_violation then
    return private.result(false, 'email_unavailable', 'This email already has an account.');
  end;

  perform private.log_event(null, v_user.user_id, 'server', 'admin_sign_up', null,
    jsonb_build_object('email', v_email), 'ok');

  return private.result(true, 'signed_up',
    'Save this PIN. Your admin access starts once the head admin approves you.',
    jsonb_build_object('pin', v_pin));
end;
$$;


-- ---------------------------------------------------------------------
-- admin_sign_in: admin password + email + PIN. Same 3-try lock.
-- ---------------------------------------------------------------------
create or replace function public.admin_sign_in(p_admin_password text, p_email text, p_pin text)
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
  c_locked  constant text := 'This account is locked. Ask the head admin to reset your PIN.';
  c_unavail constant text := 'Unable to perform this step, please contact the admin.';
begin
  if not private.check_secret('admin_password', p_admin_password) then
    perform private.log_event(null, null, 'server', 'admin_sign_in', null, null,
      'rejected', 'admin_gate_denied', 'Wrong admin password');
    return private.result(false, 'admin_gate_denied', 'Wrong admin password.');
  end if;

  select u.* into v_user from public.users u where u.email = v_email for update;

  -- A sadhak's email: say so at once, before any PIN is checked.
  if found and v_user.role = 'user' then
    perform private.log_event(null, v_user.user_id, 'server', 'admin_sign_in', null,
      jsonb_build_object('email', v_email), 'rejected', 'no_admin_access', 'Sadhak tried the admin portal');
    return private.result(false, 'no_admin_access',
      'You don''t have admin access. Please contact admin directly for access to admin portal.');
  end if;

  if found and v_user.role in ('admin', 'head_admin') and v_user.status in ('rejected', 'blocked') then
    perform private.log_event(null, v_user.user_id, 'server', 'admin_sign_in', null,
      jsonb_build_object('email', v_email, 'status', v_user.status), 'rejected', 'account_unavailable',
      'Rejected or blocked admin');
    return private.result(false, 'account_unavailable', c_unavail);
  end if;

  if not found or v_user.role not in ('admin', 'head_admin') or v_user.pin_hash is null
     or v_user.status is null or v_user.status not in ('pending', 'approved') then
    perform private.log_event(null, v_user.user_id, 'server', 'admin_sign_in', null,
      jsonb_build_object('email', v_email), 'rejected', 'sign_in_failed', 'Not an admin account');
    return private.result(false, 'sign_in_failed', c_fail);
  end if;

  if v_user.locked then
    perform private.log_event(null, v_user.user_id, 'server', 'admin_sign_in', null,
      jsonb_build_object('email', v_email), 'rejected', 'account_locked', 'Account is locked');
    return private.result(false, 'account_locked', c_locked);
  end if;

  if extensions.crypt(v_pin, v_user.pin_hash) <> v_user.pin_hash then
    update public.users
       set failed_tries = failed_tries + 1, locked = (failed_tries + 1 >= 3)
     where user_id = v_user.user_id
    returning * into v_user;
    perform private.log_event(null, v_user.user_id, 'server', 'admin_sign_in', null,
      jsonb_build_object('email', v_email, 'failed_tries', v_user.failed_tries),
      'rejected', case when v_user.locked then 'account_locked' else 'wrong_pin' end, 'Wrong PIN');
    return private.result(false, case when v_user.locked then 'account_locked' else 'sign_in_failed' end,
                          case when v_user.locked then c_locked else c_fail end);
  end if;

  update public.users set failed_tries = 0 where user_id = v_user.user_id;

  if v_user.status = 'pending' then
    perform private.log_event(null, v_user.user_id, 'server', 'admin_sign_in', null,
      jsonb_build_object('email', v_email), 'rejected', 'admin_pending', 'Admin not yet approved');
    return private.result(false, 'admin_pending',
      'Your admin access is waiting for the head admin''s approval.');
  end if;

  v_session := private.start_session(v_user.user_id);
  perform private.log_event((v_session->>'session_id')::uuid, v_user.user_id,
    'server', 'admin_login', null, null, 'ok');

  return private.result(true, 'signed_in', 'Welcome.', jsonb_build_object(
    'token', v_session->>'token', 'user_name', v_user.user_name, 'role', v_user.role));
end;
$$;


-- =====================================================================
-- USERS
-- =====================================================================

-- ---------------------------------------------------------------------
-- admin_list_users: everyone, optionally filtered by status
-- ('pending', 'approved', 'rejected', 'blocked', 'empty' or null = all).
-- ---------------------------------------------------------------------
create or replace function public.admin_list_users(p_token text, p_status text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_users   jsonb;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'user_id',              u.user_id,
           'email',                u.email,
           'user_name',            u.user_name,
           'role',                 u.role,
           'status',               coalesce(u.status, 'empty'),
           'locked',               u.locked,
           'profile',              u.profile,
           'created_at',           u.created_at,
           'approved_at',          u.approved_at,
           'rejected_at',          u.rejected_at,
           'blocked_at',           u.blocked_at,
           'entries_delete_after', u.entries_delete_after,
           'admin_label',          private.admin_label(u.role, u.profile),
           'profile_complete',     private.profile_complete(u.profile),
           -- Tasks: every timeline the person joined or has entries in.
           -- 'current' = the timeline has not ended yet (IST).
           'tasks', (
             select coalesce(jsonb_agg(jsonb_build_object(
                      'timeline_id',   t.timeline_id,
                      'title_name',    ti.title_name,
                      'category_name', c.category_name,
                      'start_date',    t.start_date,
                      'end_date',      t.end_date,
                      'enrolled',      exists (select 1 from public.enrollments en
                                                where en.user_id = u.user_id and en.timeline_id = t.timeline_id),
                      'current',       t.end_date >= private.ist_today())
                      order by t.start_date desc), '[]'::jsonb)
               from public.timelines t
               join public.titles ti     on ti.title_id = t.title_id
               join public.categories c  on c.category_id = ti.category_id
              where exists (select 1 from public.enrollments en
                             where en.user_id = u.user_id and en.timeline_id = t.timeline_id)
                 or exists (select 1 from public.submissions s
                             where s.user_id = u.user_id and s.timeline_id = t.timeline_id)))
           order by u.created_at desc), '[]'::jsonb)
    into v_users
    from public.users u
   where p_status is null or coalesce(u.status, 'empty') = p_status;

  return private.result(true, 'users', 'OK', jsonb_build_object('users', v_users));
end;
$$;


-- ---------------------------------------------------------------------
-- Admin tags: "Head admin", "Admin 1", "Admin 2"… The number is kept in
-- the person's profile (admin_no) from the moment they become an admin;
-- a new admin gets the smallest number not used by an approved admin.
-- ---------------------------------------------------------------------
create or replace function private.admin_label(p_role text, p_profile jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_role
           when 'head_admin' then 'Head admin'
           when 'admin' then trim('Admin ' || coalesce(p_profile->>'admin_no', ''))
         end;
$$;

create or replace function private.next_admin_no()
returns integer
language sql
stable
set search_path = ''
as $$
  select min(n) from generate_series(1, 10) n
   where not exists (select 1 from public.users u
                      where u.role = 'admin' and u.status = 'approved'
                        and (u.profile->>'admin_no')::int = n);
$$;

-- A sadhak can be approved only once they have given their WhatsApp
-- group and name (asked on their first sign-in).
create or replace function private.profile_complete(p_profile jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(trim(p_profile->>'whatsapp_group'), '') <> ''
     and coalesce(trim(p_profile->>'whatsapp_name'), '') <> '';
$$;


-- ---------------------------------------------------------------------
-- admin_set_status: one function for every status change.
--   'approve'          pending → approved
--   'reject'           pending/approved → rejected; 15-day deletion starts (M24)
--   'block'            any → blocked
--   'readmit'          blocked → empty (may generate a new PIN)  (M27)
--   'cancel_deletion'  rejected (timer running) → p_new_status:
--                      'approved' (PIN keeps working) or
--                      'empty'    (PIN deleted, data kept)        (M26)
-- Acting on an admin, or approving one, needs the head admin.
-- Approving an admin is refused if 4 admins are already approved.
-- ---------------------------------------------------------------------
create or replace function public.admin_set_status(
  p_token       text,
  p_user_id     uuid,
  p_action      text,
  p_new_status  text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_actor   public.users;
  v_target  public.users;
  v_after   public.users;
  v_code    text;
  v_message text;
  v_admins  integer;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;
  select u.* into v_actor from public.users u where u.user_id = v_session.user_id;

  select u.* into v_target from public.users u where u.user_id = p_user_id for update;

  <<checks>>
  begin
    if not found then
      v_code := 'user_not_found'; v_message := 'User not found.'; exit checks;
    end if;
    if v_target.user_id = v_actor.user_id then
      v_code := 'not_on_self'; v_message := 'You cannot change your own status.'; exit checks;
    end if;
    if v_target.role = 'head_admin' then
      v_code := 'head_admin_protected';
      v_message := 'The head admin can only be changed in Supabase.'; exit checks;
    end if;
    if v_target.role = 'admin' and v_actor.role <> 'head_admin' then
      v_code := 'head_admin_only'; v_message := 'Only the head admin can change an admin.'; exit checks;
    end if;

    if p_action = 'approve' then
      if v_target.status is distinct from 'pending' then
        v_code := 'wrong_status'; v_message := 'Only pending users can be approved.'; exit checks;
      end if;
      if v_target.role = 'user' and not private.profile_complete(v_target.profile) then
        v_code := 'profile_incomplete';
        v_message := 'They have not given their WhatsApp group and name yet. They are asked on their first sign-in.';
        exit checks;
      end if;
      if v_target.role = 'admin' then
        select count(*) into v_admins from public.users u
         where u.role in ('admin', 'head_admin') and u.status = 'approved';
        if v_admins >= 4 then
          v_code := 'admin_limit'; v_message := 'There are already 4 approved admins.'; exit checks;
        end if;
      end if;
      update public.users
         set status = 'approved', approved_at = now(), approved_by_user_id = v_actor.user_id,
             profile = case when role = 'admin'
                            then profile || jsonb_build_object('admin_no', private.next_admin_no())
                            else profile end
       where user_id = p_user_id;

    elsif p_action = 'reject' then
      if coalesce(v_target.status, '') not in ('pending', 'approved') then
        v_code := 'wrong_status'; v_message := 'Only pending or approved users can be rejected.'; exit checks;
      end if;
      update public.users
         set status = 'rejected', rejected_at = now(), rejected_by_user_id = v_actor.user_id,
             entries_delete_after = now() + interval '15 days'
       where user_id = p_user_id;
      perform private.end_user_sessions(p_user_id);

    elsif p_action = 'block' then
      if v_target.status = 'blocked' then
        v_code := 'wrong_status'; v_message := 'This user is already blocked.'; exit checks;
      end if;
      update public.users
         set status = 'blocked', blocked_at = now(), blocked_by_user_id = v_actor.user_id,
             entries_delete_after = null
       where user_id = p_user_id;
      perform private.end_user_sessions(p_user_id);

    elsif p_action = 'readmit' then
      if v_target.status is distinct from 'blocked' then
        v_code := 'wrong_status'; v_message := 'Only blocked users can be re-admitted.'; exit checks;
      end if;
      update public.users
         set status = null, pin_hash = null, failed_tries = 0, locked = false,
             entries_delete_after = null
       where user_id = p_user_id;

    elsif p_action = 'cancel_deletion' then
      if v_target.status is distinct from 'rejected' or v_target.entries_delete_after is null then
        v_code := 'wrong_status'; v_message := 'There is no scheduled deletion to cancel.'; exit checks;
      end if;
      if p_new_status = 'approved' and v_target.role = 'user' and not private.profile_complete(v_target.profile) then
        v_code := 'profile_incomplete';
        v_message := 'They have not given their WhatsApp group and name, so they can only go back to empty.';
        exit checks;
      end if;
      if p_new_status = 'approved' then
        update public.users
           set status = 'approved', entries_delete_after = null,
               approved_at = now(), approved_by_user_id = v_actor.user_id
         where user_id = p_user_id;
      elsif p_new_status = 'empty' then
        update public.users
           set status = null, pin_hash = null, failed_tries = 0, locked = false,
               entries_delete_after = null
         where user_id = p_user_id;
      else
        v_code := 'new_status_required';
        v_message := 'Choose approved or empty when cancelling a deletion.'; exit checks;
      end if;

    else
      v_code := 'unknown_action'; v_message := 'Unknown action.'; exit checks;
    end if;
  end checks;

  if v_code is not null then
    perform private.log_event(v_session.session_id, v_actor.user_id, 'server', 'admin_set_status',
      p_user_id::text, jsonb_build_object('action', p_action, 'new_status', p_new_status),
      'rejected', v_code, v_message);
    return private.result(false, v_code, v_message);
  end if;

  select u.* into v_after from public.users u where u.user_id = p_user_id;

  perform private.log_event(v_session.session_id, v_actor.user_id, 'server', 'admin_set_status',
    p_user_id::text, jsonb_build_object(
      'action', p_action,
      'before', jsonb_build_object('status', v_target.status, 'entries_delete_after', v_target.entries_delete_after),
      'after',  jsonb_build_object('status', v_after.status,  'entries_delete_after', v_after.entries_delete_after)),
    'ok');

  return private.result(true, 'status_changed', 'Done.', jsonb_build_object(
    'user_id', p_user_id, 'status', coalesce(v_after.status, 'empty'),
    'entries_delete_after', v_after.entries_delete_after));
end;
$$;


-- (There is no separate "unlock": unlocking always means a new PIN,
--  through admin_reset_pin, so a locked account never reopens with the
--  PIN that was being guessed.)


-- ---------------------------------------------------------------------
-- admin_reset_pin: makes a new PIN, shows it once to the admin to send
-- personally, stores only its hash. Also unlocks. (M17)
-- ---------------------------------------------------------------------
create or replace function public.admin_reset_pin(p_token text, p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_actor   public.users;
  v_target  public.users;
  v_pin     text;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;
  select u.* into v_actor from public.users u where u.user_id = v_session.user_id;

  select u.* into v_target from public.users u where u.user_id = p_user_id for update;
  if not found or coalesce(v_target.status, '') not in ('pending', 'approved') or v_target.role = 'head_admin'
     or (v_target.role = 'admin' and v_actor.role <> 'head_admin') then
    perform private.log_event(v_session.session_id, v_actor.user_id, 'server', 'admin_reset_pin',
      p_user_id::text, null, 'rejected', 'not_allowed', 'PIN reset not allowed for this user');
    return private.result(false, 'not_allowed',
      'A PIN can be reset only for pending or approved users (admins: head admin only).');
  end if;

  v_pin := private.generate_pin();
  update public.users
     set pin_hash = extensions.crypt(v_pin, extensions.gen_salt('bf', 8)),
         failed_tries = 0, locked = false
   where user_id = p_user_id;
  perform private.end_user_sessions(p_user_id);

  perform private.log_event(v_session.session_id, v_actor.user_id, 'server', 'admin_reset_pin',
    p_user_id::text, null, 'ok');                       -- the PIN itself is never logged

  return private.result(true, 'pin_reset',
    'New PIN shown once. Send it to the person yourself.', jsonb_build_object('pin', v_pin));
end;
$$;


-- =====================================================================
-- CONFIG: categories, titles, entry types, timelines, points
-- Each save creates (id = null) or updates (id given) one row.
-- =====================================================================

-- ---------------------------------------------------------------------
-- admin_get_config: everything the config screens need, in one call.
-- ---------------------------------------------------------------------
create or replace function public.admin_get_config(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  return private.result(true, 'config', 'OK', jsonb_build_object(
    'categories', (select coalesce(jsonb_agg(to_jsonb(c) order by c.category_name), '[]'::jsonb)
                     from public.categories c),
    'titles',     (select coalesce(jsonb_agg(to_jsonb(t) order by t.title_name), '[]'::jsonb)
                     from public.titles t),
    'entry_types',(select coalesce(jsonb_agg(to_jsonb(e) order by e.entry_type_name), '[]'::jsonb)
                     from public.entry_types e),
    'timelines',  (select coalesce(jsonb_agg(to_jsonb(tl) order by tl.start_date desc), '[]'::jsonb)
                     from public.timelines tl),
    'timeline_points', (select coalesce(jsonb_agg(to_jsonb(tp)), '[]'::jsonb)
                          from public.timeline_points tp)));
end;
$$;


-- One shared routine for saving simple name-only rows, so the three
-- name tables behave identically.
create or replace function public.admin_save_category(p_token text, p_category_id uuid, p_category_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_before  jsonb;
  v_id      uuid := p_category_id;
  v_state   text;
  v_constr  text;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select to_jsonb(c) into v_before from public.categories c where c.category_id = p_category_id;

  begin
    if p_category_id is null then
      insert into public.categories (category_name) values (trim(p_category_name))
      returning category_id into v_id;
    else
      update public.categories set category_name = trim(p_category_name)
       where category_id = p_category_id;
      if not found then
        return private.result(false, 'not_found', 'Category not found.');
      end if;
    end if;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_constr = constraint_name;
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_save_category',
      p_category_id::text, jsonb_build_object('category_name', p_category_name), 'rejected', v_state, v_constr);
    return private.result(false, 'save_failed', private.friendly_error(v_state, v_constr));
  end;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_save_category',
    v_id::text, jsonb_build_object('before', v_before,
      'after', (select to_jsonb(c) from public.categories c where c.category_id = v_id)), 'ok');
  return private.result(true, 'saved', 'Saved.', jsonb_build_object('category_id', v_id));
end;
$$;

create or replace function public.admin_save_title(
  p_token text, p_title_id uuid, p_category_id uuid, p_title_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_before  jsonb;
  v_id      uuid := p_title_id;
  v_state   text;
  v_constr  text;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select to_jsonb(t) into v_before from public.titles t where t.title_id = p_title_id;

  begin
    if p_title_id is null then
      insert into public.titles (category_id, title_name) values (p_category_id, trim(p_title_name))
      returning title_id into v_id;
    else
      update public.titles set category_id = p_category_id, title_name = trim(p_title_name)
       where title_id = p_title_id;
      if not found then
        return private.result(false, 'not_found', 'Title not found.');
      end if;
    end if;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_constr = constraint_name;
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_save_title',
      p_title_id::text, jsonb_build_object('title_name', p_title_name), 'rejected', v_state, v_constr);
    return private.result(false, 'save_failed', private.friendly_error(v_state, v_constr));
  end;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_save_title',
    v_id::text, jsonb_build_object('before', v_before,
      'after', (select to_jsonb(t) from public.titles t where t.title_id = v_id)), 'ok');
  return private.result(true, 'saved', 'Saved.', jsonb_build_object('title_id', v_id));
end;
$$;

create or replace function public.admin_save_entry_type(p_token text, p_entry_type_id uuid, p_entry_type_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_before  jsonb;
  v_id      uuid := p_entry_type_id;
  v_state   text;
  v_constr  text;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select to_jsonb(e) into v_before from public.entry_types e where e.entry_type_id = p_entry_type_id;

  begin
    if p_entry_type_id is null then
      insert into public.entry_types (entry_type_name) values (trim(p_entry_type_name))
      returning entry_type_id into v_id;
    else
      update public.entry_types set entry_type_name = trim(p_entry_type_name)
       where entry_type_id = p_entry_type_id;
      if not found then
        return private.result(false, 'not_found', 'Entry type not found.');
      end if;
    end if;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_constr = constraint_name;
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_save_entry_type',
      p_entry_type_id::text, jsonb_build_object('entry_type_name', p_entry_type_name), 'rejected', v_state, v_constr);
    return private.result(false, 'save_failed', private.friendly_error(v_state, v_constr));
  end;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_save_entry_type',
    v_id::text, jsonb_build_object('before', v_before,
      'after', (select to_jsonb(e) from public.entry_types e where e.entry_type_id = v_id)), 'ok');
  return private.result(true, 'saved', 'Saved.', jsonb_build_object('entry_type_id', v_id));
end;
$$;

-- ---------------------------------------------------------------------
-- admin_save_timeline: create or update a timeline and its rules.
-- The database refuses overlaps and inconsistent back-date settings.
-- ---------------------------------------------------------------------
create or replace function public.admin_save_timeline(
  p_token                            text,
  p_timeline_id                      uuid,
  p_title_id                         uuid,
  p_start_date                       date,
  p_end_date                         date,
  p_target_points                    numeric,
  p_max_submissions_per_day          integer,
  p_backdate_entry_allowed           boolean,
  p_lock_date                        date,
  p_recalc_on_change                 boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_before  jsonb;
  v_id      uuid := p_timeline_id;
  v_state   text;
  v_constr  text;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select to_jsonb(t) into v_before from public.timelines t where t.timeline_id = p_timeline_id;

  begin
    if p_timeline_id is null then
      insert into public.timelines
        (title_id, start_date, end_date, target_points, max_submissions_per_day,
         backdate_entry_allowed, lock_date, recalc_on_change)
      values
        (p_title_id, p_start_date, p_end_date, p_target_points, coalesce(p_max_submissions_per_day, 2),
         coalesce(p_backdate_entry_allowed, false), p_lock_date,
         coalesce(p_recalc_on_change, false))
      returning timeline_id into v_id;
    else
      update public.timelines
         set title_id = p_title_id, start_date = p_start_date, end_date = p_end_date,
             target_points = p_target_points,
             max_submissions_per_day = coalesce(p_max_submissions_per_day, 2),
             backdate_entry_allowed = coalesce(p_backdate_entry_allowed, false),
             lock_date = p_lock_date,
             recalc_on_change = coalesce(p_recalc_on_change, false)
       where timeline_id = p_timeline_id;
      if not found then
        return private.result(false, 'not_found', 'Timeline not found.');
      end if;
    end if;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_constr = constraint_name;
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_save_timeline',
      p_timeline_id::text, jsonb_build_object('title_id', p_title_id, 'start_date', p_start_date,
        'end_date', p_end_date), 'rejected', v_state, v_constr);
    return private.result(false, 'save_failed', private.friendly_error(v_state, v_constr));
  end;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_save_timeline',
    v_id::text, jsonb_build_object('before', v_before,
      'after', (select to_jsonb(t) from public.timelines t where t.timeline_id = v_id)), 'ok');
  return private.result(true, 'saved', 'Saved.', jsonb_build_object('timeline_id', v_id));
end;
$$;

-- ---------------------------------------------------------------------
-- admin_set_timeline_points: replaces the full list of jap types and
-- their points for one timeline.
-- p_points: [ { "entry_type_id": "<uuid>", "points_per_unit": 4 }, … ]
-- Types left out are removed from the timeline. Saved submissions keep
-- their points_at_submit, so history is never lost.
-- ---------------------------------------------------------------------
create or replace function public.admin_set_timeline_points(p_token text, p_timeline_id uuid, p_points jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_before  jsonb;
  v_state   text;
  v_constr  text;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  if jsonb_typeof(p_points) is distinct from 'array' then
    return private.result(false, 'invalid_input', 'Send the points as a list.');
  end if;

  select coalesce(jsonb_agg(to_jsonb(tp)), '[]'::jsonb) into v_before
    from public.timeline_points tp where tp.timeline_id = p_timeline_id;

  begin
    delete from public.timeline_points where timeline_id = p_timeline_id;
    insert into public.timeline_points (timeline_id, entry_type_id, points_per_unit)
    select p_timeline_id, (x->>'entry_type_id')::uuid, (x->>'points_per_unit')::numeric
      from jsonb_array_elements(p_points) x;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_constr = constraint_name;
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_set_timeline_points',
      p_timeline_id::text, p_points, 'rejected', v_state, v_constr);
    return private.result(false, 'save_failed', private.friendly_error(v_state, v_constr));
  end;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_set_timeline_points',
    p_timeline_id::text, jsonb_build_object('before', v_before, 'after', p_points), 'ok');
  return private.result(true, 'saved', 'Saved.');
end;
$$;


-- =====================================================================
-- VIEWING AND DELETING ENTRIES
-- =====================================================================

-- ---------------------------------------------------------------------
-- Target reached on (admin progress)
--
-- The date a sadhak's total first reached the timeline's target. Entries
-- are counted in jap order (chosen date, then time, then when sent), so
-- a back-dated entry counts on the day it is for. Worked out each time
-- from the entries, so deleting entries that drop the total below the
-- target makes the date go away again.
-- ---------------------------------------------------------------------
-- private.timeline_progress: everyone's progress on one timeline in a
-- single pass over its entries (one query, not one per person, so it
-- stays quick with many sadhaks): total points, today's points (IST),
-- entries, and the date the target was reached.
create or replace function private.timeline_progress(p_timeline_id uuid)
returns table (user_id uuid, total_points numeric, today_points numeric,
               submissions bigint, reached_on date)
language sql
stable
set search_path = ''
as $$
  with people as (
    select en.user_id from public.enrollments en where en.timeline_id = p_timeline_id
    union
    select s.user_id from public.submissions s where s.timeline_id = p_timeline_id
  ), per_entry as (
    select s.user_id, s.submission_id, s.chosen_date, s.chosen_time, s.received_at,
           sum(case when t.recalc_on_change
                    then coalesce(tp.points_per_unit * l.count, l.points_at_submit)
                    else l.points_at_submit end) as pts,
           max(t.target_points) as target
      from public.submissions s
      join public.timelines t        on t.timeline_id = s.timeline_id
      join public.submission_lines l on l.submission_id = s.submission_id
      left join public.timeline_points tp
             on tp.timeline_id = s.timeline_id and tp.entry_type_id = l.entry_type_id
     where s.timeline_id = p_timeline_id
     group by s.user_id, s.submission_id, s.chosen_date, s.chosen_time, s.received_at
  ), running as (
    select e.*, sum(e.pts) over (partition by e.user_id
                                 order by e.chosen_date, e.chosen_time, e.received_at, e.submission_id) as run
      from per_entry e
  ), agg as (
    select r.user_id,
           sum(r.pts) as total,
           coalesce(sum(r.pts) filter (where r.chosen_date = private.ist_today()), 0) as today,
           count(*) as subs,
           min(r.chosen_date) filter (where r.run >= r.target) as reached
      from running r
     group by r.user_id
  )
  select p.user_id, coalesce(a.total, 0), coalesce(a.today, 0), coalesce(a.subs, 0), a.reached
    from people p left join agg a on a.user_id = p.user_id;
$$;

-- admin_overview: every participant's progress on one timeline, with
-- the percentage done (not capped at 100) and the date the target was
-- reached (null while it hasn't been).
create or replace function public.admin_overview(p_token text, p_timeline_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_target  numeric;
  v_rows    jsonb;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select t.target_points into v_target from public.timelines t where t.timeline_id = p_timeline_id;

  select coalesce(jsonb_agg(jsonb_build_object(
           'user_id',           u.user_id,
           'user_name',         u.user_name,
           'email',             u.email,
           'status',            coalesce(u.status, 'empty'),
           'total_points',      pr.total_points,
           'today_points',      pr.today_points,
           'percent_done',      case when v_target > 0 then round(pr.total_points * 100 / v_target, 1) else 0 end,
           'target_reached_on', pr.reached_on,
           'submissions',       pr.submissions)
         order by pr.total_points desc, u.user_name), '[]'::jsonb)
    into v_rows
    from private.timeline_progress(p_timeline_id) pr
    join public.users u on u.user_id = pr.user_id;

  return private.result(true, 'overview', 'OK', jsonb_build_object(
    'target_points', v_target, 'participants', v_rows));
end;
$$;



-- ---------------------------------------------------------------------
-- admin_list_entries: submissions of one or more users for one
-- timeline, each with its lines (and their ids, for deleting).
-- ---------------------------------------------------------------------
create or replace function public.admin_list_entries(p_token text, p_user_ids uuid[], p_timeline_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_items   jsonb;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select coalesce(jsonb_agg(item order by item->>'chosen_date' desc, item->>'chosen_time' desc), '[]'::jsonb)
    into v_items
    from (
      select jsonb_build_object(
               'submission_id', s.submission_id,
               'user_id',       s.user_id,
               'user_name',     u.user_name,
               'chosen_date',   s.chosen_date,
               'chosen_time',   s.chosen_time,
               'received_at',   s.received_at,
               'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                                 'submission_line_id', l.submission_line_id,
                                 'entry_type_name',    e.entry_type_name,
                                 'count',              l.count,
                                 'detail',             l.detail,
                                 'points_at_submit',   l.points_at_submit)
                                 order by e.entry_type_name), '[]'::jsonb)
                           from public.submission_lines l
                           join public.entry_types e on e.entry_type_id = l.entry_type_id
                          where l.submission_id = s.submission_id)) as item
        from public.submissions s
        join public.users u on u.user_id = s.user_id
       where s.user_id = any (p_user_ids)
         and s.timeline_id = p_timeline_id
    ) x;

  return private.result(true, 'entries', 'OK', jsonb_build_object('submissions', v_items));
end;
$$;


-- ---------------------------------------------------------------------
-- admin_delete_entries: Delete now (S6). Removes the chosen lines.
-- A submission left with no lines is removed too, so it stops counting
-- toward the daily limit. Works for any user, whatever their status.
-- ---------------------------------------------------------------------
create or replace function public.admin_delete_entries(p_token text, p_line_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session      public.sessions;
  v_deleted      jsonb;
  v_lines        integer;
  v_emptied      uuid[];
  v_affected     text;
  v_target       text;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  -- Write down exactly what is about to go, in words, before it goes:
  -- whose entry, which task, which date and time, which jap, how many.
  select string_agg(format('%s (%s) · %s · %s %s IST · %s · count %s · %s pts',
             u.user_name, u.email, ti.title_name,
             to_char(s.chosen_date, 'DD Mon YYYY'), to_char(s.chosen_time, 'HH24:MI'),
             e.entry_type_name, l.count, trim_scale(l.points_at_submit)),
           '; ' order by u.user_name, s.chosen_date, s.chosen_time, e.entry_type_name),
         case when count(distinct s.user_id) = 1 then (array_agg(s.user_id))[1]::text end
    into v_affected, v_target
    from public.submission_lines l
    join public.submissions s  on s.submission_id = l.submission_id
    join public.users u        on u.user_id = s.user_id
    join public.entry_types e  on e.entry_type_id = l.entry_type_id
    join public.timelines t    on t.timeline_id = s.timeline_id
    join public.titles ti      on ti.title_id = t.title_id
   where l.submission_line_id = any (p_line_ids);

  with gone as (
    delete from public.submission_lines l
     where l.submission_line_id = any (p_line_ids)
    returning l.*
  )
  select coalesce(jsonb_agg(to_jsonb(gone)), '[]'::jsonb), count(*),
         array_agg(distinct gone.submission_id)
    into v_deleted, v_lines, v_emptied
    from gone;

  -- Remove submissions that now have no lines left.
  delete from public.submissions s
   where s.submission_id = any (coalesce(v_emptied, '{}'))
     and not exists (select 1 from public.submission_lines l where l.submission_id = s.submission_id);

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_delete_entries',
    v_target, jsonb_build_object('affected', v_affected, 'deleted_lines', v_deleted), 'ok');

  return private.result(true, 'deleted', v_lines || ' entr' || case when v_lines = 1 then 'y' else 'ies' end || ' deleted.',
    jsonb_build_object('deleted_lines', v_lines));
end;
$$;


-- ---------------------------------------------------------------------
-- private.describe_target: who or what an event was about, in words,
-- for the log's "Affected" column. Words saved at the time (payload
-- 'affected') win; otherwise the target id is looked up; for something
-- since deleted, the 'before' copy saved in the payload is used.
-- ---------------------------------------------------------------------
create or replace function private.describe_target(p_target text, p_payload jsonb)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_id   uuid;
  v_text text;
  v_b    jsonb := p_payload->'before';
begin
  if p_payload ? 'affected' and p_payload->>'affected' is not null then
    return p_payload->>'affected';
  end if;
  if p_target is null or p_target !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  v_id := p_target::uuid;

  select u.user_name || ' (' || u.email || ')' into v_text from public.users u where u.user_id = v_id;
  if v_text is not null then return v_text; end if;

  select 'Task: ' || ti.title_name || ' · ' || to_char(t.start_date, 'DD Mon YYYY') || ' – ' || to_char(t.end_date, 'DD Mon YYYY')
    into v_text
    from public.timelines t join public.titles ti on ti.title_id = t.title_id where t.timeline_id = v_id;
  if v_text is not null then return v_text; end if;

  select 'Title: ' || title_name into v_text from public.titles where title_id = v_id;
  if v_text is not null then return v_text; end if;
  select 'Category: ' || category_name into v_text from public.categories where category_id = v_id;
  if v_text is not null then return v_text; end if;
  select 'Jap type: ' || entry_type_name into v_text from public.entry_types where entry_type_id = v_id;
  if v_text is not null then return v_text; end if;

  -- Deleted since: use the copy saved in the event.
  if v_b is not null and jsonb_typeof(v_b) = 'object' then
    return coalesce('Category: ' || (v_b->>'category_name'),
                    'Title: ' || (v_b->>'title_name'),
                    'Jap type: ' || (v_b->>'entry_type_name'),
                    'Task: ' || (v_b->>'start_date') || ' – ' || (v_b->>'end_date'));
  end if;
  return null;
end;
$$;


-- ---------------------------------------------------------------------
-- admin_event_log: read the trace, newest first, with optional filters.
-- The page can turn the result into a .csv or .md download, so no
-- extra server function is needed for exports.
-- ---------------------------------------------------------------------
create or replace function public.admin_event_log(
  p_token       text,
  p_user_id     uuid default null,
  p_session_id  uuid default null,
  p_from        timestamptz default null,
  p_to          timestamptz default null,
  p_limit       integer default 500)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_rows    jsonb;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select coalesce(jsonb_agg(r order by (r->>'occurred_at') desc), '[]'::jsonb) into v_rows
    from (
      select jsonb_build_object(
               'event_id',      e.event_id,
               'occurred_at',   (e.occurred_at at time zone 'Asia/Kolkata'),
               'session_id',    e.session_id,
               'seq',           e.seq,
               'user_name',     u.user_name,
               'email',         u.email,
               'actor_label',   private.admin_label(u.role, u.profile),
               'source',        e.source,
               'event_type',    e.event_type,
               'target',        e.target,
               'affected',      private.describe_target(e.target, e.payload),
               'payload',       e.payload,
               'outcome',       e.outcome,
               'error_code',    e.error_code,
               'error_message', e.error_message) as r
        from public.event_log e
        left join public.users u on u.user_id = e.user_id
       where (p_user_id is null or e.user_id = p_user_id)
         and (p_session_id is null or e.session_id = p_session_id)
         and (p_from is null or e.occurred_at >= p_from)
         and (p_to is null or e.occurred_at < p_to)
       order by e.occurred_at desc
       limit least(greatest(coalesce(p_limit, 500), 1), 5000)
    ) x;

  return private.result(true, 'events', 'OK', jsonb_build_object('events', v_rows));
end;
$$;


-- ---------------------------------------------------------------------
-- Deleting pieces of the task tree
--
-- Rule: history is never lost by accident. A piece can only be deleted
-- when nothing depends on it:
--   category   → only if it has no titles
--   title      → only if it has no timelines
--   timeline   → only if nobody has submitted to it (its points list
--                goes with it)
--   jap type   → only if no timeline uses it and no submission has it
-- Otherwise the admin gets a plain message saying what to remove first.
-- ---------------------------------------------------------------------
create or replace function public.admin_delete_category(p_token text, p_category_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_before  jsonb;
  v_count   integer;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select to_jsonb(c) into v_before from public.categories c where c.category_id = p_category_id for update;
  if v_before is null then
    return private.result(false, 'not_found', 'Category not found.');
  end if;

  select count(*) into v_count from public.titles t where t.category_id = p_category_id;
  if v_count > 0 then
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_delete_category',
      p_category_id::text, v_before, 'rejected', 'in_use', 'Category has titles');
    return private.result(false, 'in_use',
      'This category still has ' || v_count || ' title(s). Delete those first.');
  end if;

  delete from public.categories where category_id = p_category_id;
  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_delete_category',
    p_category_id::text, jsonb_build_object('before', v_before), 'ok');
  return private.result(true, 'deleted', 'Category deleted.');
end;
$$;

create or replace function public.admin_delete_title(p_token text, p_title_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_before  jsonb;
  v_count   integer;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select to_jsonb(t) into v_before from public.titles t where t.title_id = p_title_id for update;
  if v_before is null then
    return private.result(false, 'not_found', 'Title not found.');
  end if;

  select count(*) into v_count from public.timelines tl where tl.title_id = p_title_id;
  if v_count > 0 then
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_delete_title',
      p_title_id::text, v_before, 'rejected', 'in_use', 'Title has timelines');
    return private.result(false, 'in_use',
      'This title still has ' || v_count || ' timeline(s). Delete those first.');
  end if;

  delete from public.titles where title_id = p_title_id;
  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_delete_title',
    p_title_id::text, jsonb_build_object('before', v_before), 'ok');
  return private.result(true, 'deleted', 'Title deleted.');
end;
$$;

create or replace function public.admin_delete_timeline(p_token text, p_timeline_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_before  jsonb;
  v_points  jsonb;
  v_count   integer;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select to_jsonb(t) into v_before from public.timelines t where t.timeline_id = p_timeline_id for update;
  if v_before is null then
    return private.result(false, 'not_found', 'Timeline not found.');
  end if;

  select count(*) into v_count from public.submissions s where s.timeline_id = p_timeline_id;
  if v_count > 0 then
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_delete_timeline',
      p_timeline_id::text, v_before, 'rejected', 'in_use', 'Timeline has submissions');
    return private.result(false, 'in_use',
      'Sadhaks have made ' || v_count || ' submission(s) on this timeline, so it is kept to protect their history.');
  end if;

  select coalesce(jsonb_agg(to_jsonb(tp)), '[]'::jsonb) into v_points
    from public.timeline_points tp where tp.timeline_id = p_timeline_id;

  delete from public.enrollments where timeline_id = p_timeline_id;
  delete from public.timeline_points where timeline_id = p_timeline_id;
  delete from public.timelines where timeline_id = p_timeline_id;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_delete_timeline',
    p_timeline_id::text, jsonb_build_object('before', v_before, 'points', v_points), 'ok');
  return private.result(true, 'deleted', 'Timeline deleted.');
end;
$$;

create or replace function public.admin_delete_entry_type(p_token text, p_entry_type_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session   public.sessions;
  v_before    jsonb;
  v_timelines integer;
  v_lines     integer;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;

  select to_jsonb(e) into v_before from public.entry_types e where e.entry_type_id = p_entry_type_id for update;
  if v_before is null then
    return private.result(false, 'not_found', 'Jap type not found.');
  end if;

  select count(*) into v_timelines from public.timeline_points tp where tp.entry_type_id = p_entry_type_id;
  select count(*) into v_lines     from public.submission_lines l where l.entry_type_id = p_entry_type_id;

  if v_timelines > 0 or v_lines > 0 then
    perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_delete_entry_type',
      p_entry_type_id::text, v_before, 'rejected', 'in_use', 'Jap type in use');
    return private.result(false, 'in_use', case
      when v_lines > 0 then 'Sadhaks have entered this jap type, so it is kept to protect their history.'
      else 'This jap type is used by ' || v_timelines || ' timeline(s). Remove it from those first.'
    end);
  end if;

  delete from public.entry_types where entry_type_id = p_entry_type_id;
  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_delete_entry_type',
    p_entry_type_id::text, jsonb_build_object('before', v_before), 'ok');
  return private.result(true, 'deleted', 'Jap type deleted.');
end;
$$;


-- ---------------------------------------------------------------------
-- Backgrounds on the admin page
-- Each admin picks their own; the head admin sets one default for
-- everyone (sadhaks and admins) who hasn't picked their own, and for the
-- sign-in screens. The default is kept in public.app_settings.
-- ---------------------------------------------------------------------
-- admin_get_theme: this admin's own choice (null = use the default),
-- the default for everyone, and whether they may change the default.
create or replace function public.admin_get_theme(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_user    public.users;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;
  select u.* into v_user from public.users u where u.user_id = v_session.user_id;

  return private.result(true, 'theme', 'OK', jsonb_build_object(
    'my_theme',      v_user.profile->>'admin_background',
    'default_theme', (select s.setting_value->>'id' from public.app_settings s
                       where s.setting_key = 'default_background'),
    'can_set_default', v_user.role = 'head_admin'));
end;
$$;

-- admin_set_theme: save this admin's own choice; null goes back to
-- following the default.
create or replace function public.admin_set_theme(p_token text, p_background_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;
  if p_background_id is not null and p_background_id !~ '^[a-z0-9-]{1,40}$' then
    return private.result(false, 'invalid_input', 'Unknown background.');
  end if;

  update public.users u
     set profile = case when p_background_id is null then u.profile - 'admin_background'
                        else u.profile || jsonb_build_object('admin_background', p_background_id) end
   where u.user_id = v_session.user_id;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server',
    'admin_set_theme', p_background_id, null, 'ok');
  return private.result(true, 'saved', 'Saved.');
end;
$$;

-- admin_set_default_theme: head admin only. Changes the background for
-- everyone who has not picked their own, and on the sign-in screens.
create or replace function public.admin_set_default_theme(p_token text, p_background_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_role    text;
  v_before  text;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;
  select u.role into v_role from public.users u where u.user_id = v_session.user_id;
  if v_role <> 'head_admin' then
    perform private.log_event(v_session.session_id, v_session.user_id, 'server',
      'admin_set_default_theme', p_background_id, null, 'rejected', 'head_admin_only', 'Not the head admin');
    return private.result(false, 'head_admin_only', 'Only the head admin can change the default.');
  end if;
  if coalesce(p_background_id, '') !~ '^[a-z0-9-]{1,40}$' then
    return private.result(false, 'invalid_input', 'Unknown background.');
  end if;

  select s.setting_value->>'id' into v_before from public.app_settings s
   where s.setting_key = 'default_background';

  insert into public.app_settings (setting_key, setting_value, updated_at, updated_by)
  values ('default_background', jsonb_build_object('id', p_background_id), now(), v_session.user_id)
  on conflict (setting_key) do update
     set setting_value = excluded.setting_value, updated_at = now(), updated_by = excluded.updated_by;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_set_default_theme',
    p_background_id, jsonb_build_object('affected', 'Default background: '
      || coalesce(v_before, 'none') || ' → ' || p_background_id), 'ok');
  return private.result(true, 'saved', 'Default background saved for everyone.');
end;
$$;


-- ---------------------------------------------------------------------
-- admin_set_role: make someone an admin, or remove them
--
-- Besides the admin sign-up page, the head admin can make any approved sadhak an admin, or turn an admin
-- back into a sadhak. Admins are numbered (Admin 1, Admin 2…) so the log
-- and the user list show who is who. At most 4 approved admins,
-- counting the head admin. The head admin is still changed only in
-- Supabase.
-- ---------------------------------------------------------------------
create or replace function public.admin_set_role(p_token text, p_user_id uuid, p_make_admin boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_actor   public.users;
  v_target  public.users;
  v_count   integer;
  v_no      integer;
  v_code    text;
  v_message text;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;
  select u.* into v_actor from public.users u where u.user_id = v_session.user_id;
  select u.* into v_target from public.users u where u.user_id = p_user_id for update;

  <<checks>>
  begin
    if v_actor.role <> 'head_admin' then
      v_code := 'head_admin_only'; v_message := 'Only the head admin can make or remove admins.'; exit checks;
    end if;
    if not found or v_target.user_id = v_actor.user_id or v_target.role = 'head_admin' then
      v_code := 'not_allowed'; v_message := 'This person''s role can''t be changed here.'; exit checks;
    end if;
    if p_make_admin then
      if v_target.role <> 'user' or v_target.status is distinct from 'approved' then
        v_code := 'not_allowed'; v_message := 'Only an approved sadhak can be made an admin.'; exit checks;
      end if;
      select count(*) into v_count from public.users u
       where u.role in ('admin', 'head_admin') and u.status = 'approved';
      if v_count >= 4 then
        v_code := 'admin_limit'; v_message := 'There are already 4 approved admins.'; exit checks;
      end if;
    elsif v_target.role <> 'admin' then
      v_code := 'not_allowed'; v_message := 'This person is not an admin.'; exit checks;
    end if;
  end checks;

  if v_code is not null then
    perform private.log_event(v_session.session_id, v_actor.user_id, 'server', 'admin_set_role',
      p_user_id::text, jsonb_build_object('make_admin', p_make_admin), 'rejected', v_code, v_message);
    return private.result(false, v_code, v_message);
  end if;

  if p_make_admin then
    v_no := private.next_admin_no();
    update public.users
       set role = 'admin', profile = profile || jsonb_build_object('admin_no', v_no)
     where user_id = p_user_id;
  else
    -- Their admin page stops working at once (require_admin checks the
    -- role); their sadhak sign-in keeps working.
    update public.users set role = 'user', profile = profile - 'admin_no' where user_id = p_user_id;
  end if;

  perform private.log_event(v_session.session_id, v_actor.user_id, 'server', 'admin_set_role',
    p_user_id::text, jsonb_build_object('make_admin', p_make_admin,
      'affected', v_target.user_name || ' (' || v_target.email || ')'
                  || case when p_make_admin then ' → Admin ' || v_no
                          else ' → sadhak (was ' || private.admin_label(v_target.role, v_target.profile) || ')' end),
    'ok');
  return private.result(true, 'role_changed',
    case when p_make_admin then v_target.user_name || ' is now Admin ' || v_no || '.'
         else v_target.user_name || ' is no longer an admin.' end);
end;
$$;



-- ---------------------------------------------------------------------
-- Archiving an ended task (head admin only)
--
-- The free plan allows a 500 MB database, and the activity log grows
-- every day. When a timeline has ended, the head admin downloads
-- everything about it as one file, then removes it from the database.
--
-- What one archive holds, for timeline T:
--   the task (title, dates, rules, jap types and points), every
--   participant's progress, every entry and its lines, and the
--   activity log for the task's dates (IST): events by its
--   participants, by admins, and before sign-in, plus any event that
--   names T in its details.
--
-- What is removed afterwards: T's entries, its joins, its points, T
-- itself, and those log events, except an event that another task
-- still in the database would also need (a sadhak in two tasks at
-- once: their events stay until the other task is archived too).
-- Users, titles, categories and jap types stay.
--
-- Every call does a small, quick piece (the Data API stops any call
-- after 3 seconds), and the page repeats it until done:
--   admin_archive_start   checks T has ended, starts a run
--   admin_archive_step    collects the next 2,000 log events
--   admin_archive_get     hands over the file's contents, page by page
--   admin_archive_delete  removes the next piece; refused until every
--                         page has been handed over
--   admin_storage         database size against the 500 MB limit
-- ---------------------------------------------------------------------
create table if not exists private.archive_runs (
  run_id              uuid primary key default gen_random_uuid(),
  timeline_id         uuid not null,
  task_label          text not null,
  started_by          uuid not null references public.users (user_id),
  started_at          timestamptz not null default now(),
  window_from         timestamptz not null,   -- start date, 00:00 IST
  window_to           timestamptz not null,   -- the day after the end date, 00:00 IST
  scan_at             timestamptz,            -- how far the log has been collected
  scan_id             uuid,
  snapshot_done       boolean not null default false,
  served_submissions  integer not null default 0,
  served_events       integer not null default 0,
  deleted_at          timestamptz,
  counts              jsonb
);

create table if not exists private.archive_items (
  run_id   uuid not null references private.archive_runs (run_id) on delete cascade,
  kind     text not null check (kind in ('submission', 'event')),
  item_id  uuid not null,
  sort_at  timestamptz not null,
  keep     boolean not null default false,   -- another task still needs it
  primary key (run_id, kind, item_id)
);
create index if not exists archive_items_order_idx
  on private.archive_items (run_id, kind, sort_at, item_id);

alter table private.archive_runs  enable row level security;
alter table private.archive_items enable row level security;
revoke all on private.archive_runs, private.archive_items from public, anon, authenticated;


-- Everyone who took part in a timeline: joined it, or sent an entry.
create or replace function private.timeline_people(p_timeline_id uuid)
returns setof uuid
language sql
stable
set search_path = ''
as $$
  select en.user_id from public.enrollments en where en.timeline_id = p_timeline_id
  union
  select s.user_id from public.submissions s where s.timeline_id = p_timeline_id;
$$;

-- Does timeline T's archive include this event?
create or replace function private.event_in_task(
  p_timeline_id uuid, p_from timestamptz, p_to timestamptz,
  p_at timestamptz, p_user_id uuid, p_payload jsonb)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce((p_payload ->> 'timeline_id') = p_timeline_id::text, false)
      or (p_at >= p_from and p_at < p_to
          and (p_user_id is null
               or exists (select 1 from public.users u
                           where u.user_id = p_user_id and u.role in ('admin', 'head_admin'))
               or exists (select 1 from public.enrollments en
                           where en.user_id = p_user_id and en.timeline_id = p_timeline_id)
               or exists (select 1 from public.submissions s
                           where s.user_id = p_user_id and s.timeline_id = p_timeline_id)));
$$;


create or replace function public.admin_storage(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_tables  jsonb;
begin
  v_session := private.require_admin(p_token);
  if v_session is null then
    return private.result(false, 'not_admin', 'Please sign in as an admin again.');
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('table', c.relname, 'bytes', pg_total_relation_size(c.oid))
                            order by pg_total_relation_size(c.oid) desc), '[]'::jsonb)
    into v_tables
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r';
  return private.result(true, 'storage', 'OK', jsonb_build_object(
    'database_bytes', pg_database_size(current_database()),
    'limit_bytes', 500 * 1024 * 1024,
    'tables', v_tables));
end;
$$;


create or replace function public.admin_archive_start(p_token text, p_timeline_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_t       public.timelines;
  v_label   text;
  v_run     uuid;
  v_from    timestamptz;
begin
  v_session := private.require_admin(p_token, true);
  if v_session is null then
    return private.result(false, 'not_head_admin', 'Only the head admin can archive a task.');
  end if;

  select * into v_t from public.timelines t where t.timeline_id = p_timeline_id;
  if v_t.timeline_id is null then
    return private.result(false, 'not_found', 'Timeline not found.');
  end if;
  if v_t.end_date >= private.ist_today() then
    return private.result(false, 'not_ended',
      'This task is still running. It can be archived from ' || to_char(v_t.end_date + 1, 'FMDD Mon YYYY') || '.');
  end if;

  select ti.title_name || ' · ' || to_char(v_t.start_date, 'FMDD Mon YYYY') || ' – ' || to_char(v_t.end_date, 'FMDD Mon YYYY')
    into v_label from public.titles ti where ti.title_id = v_t.title_id;

  -- A run left unfinished (closed page, lost signal) starts over.
  delete from private.archive_runs r where r.timeline_id = p_timeline_id and r.deleted_at is null;

  v_from := v_t.start_date::timestamp at time zone 'Asia/Kolkata';
  insert into private.archive_runs (timeline_id, task_label, started_by, window_from, window_to, scan_at)
  values (p_timeline_id, v_label, v_session.user_id, v_from,
          (v_t.end_date + 1)::timestamp at time zone 'Asia/Kolkata', v_from - interval '1 microsecond')
  returning run_id into v_run;

  insert into private.archive_items (run_id, kind, item_id, sort_at)
  select v_run, 'submission', s.submission_id,
         (s.chosen_date + s.chosen_time)::timestamp at time zone 'Asia/Kolkata'
    from public.submissions s where s.timeline_id = p_timeline_id;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_archive_start',
    p_timeline_id::text, jsonb_build_object('affected', 'Task: ' || v_label), 'ok');
  return private.result(true, 'started', 'Collecting.', jsonb_build_object('run_id', v_run, 'task', v_label));
end;
$$;


create or replace function public.admin_archive_step(p_token text, p_run_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_run     private.archive_runs;
  v_last_at timestamptz;
  v_last_id uuid;
  v_seen    integer;
  v_events  integer;
begin
  v_session := private.require_admin(p_token, true);
  if v_session is null then
    return private.result(false, 'not_head_admin', 'Only the head admin can archive a task.');
  end if;
  select * into v_run from private.archive_runs r where r.run_id = p_run_id and r.deleted_at is null for update;
  if v_run.run_id is null then
    return private.result(false, 'not_found', 'This archive was not found. Please start again.');
  end if;

  if not v_run.snapshot_done then
    -- The next 2,000 events of the task's dates, in time order.
    select count(*), (array_agg(b.occurred_at order by b.occurred_at desc, b.event_id desc))[1],
           (array_agg(b.event_id order by b.occurred_at desc, b.event_id desc))[1]
      into v_seen, v_last_at, v_last_id
      from (select e.event_id, e.occurred_at from public.event_log e
             where e.occurred_at >= v_run.scan_at and e.occurred_at < v_run.window_to
               and (e.occurred_at, e.event_id) > (v_run.scan_at, coalesce(v_run.scan_id, '00000000-0000-0000-0000-000000000000'::uuid))
             order by e.occurred_at, e.event_id
             limit 2000) b;

    if v_seen > 0 then
      insert into private.archive_items (run_id, kind, item_id, sort_at, keep)
      select p_run_id, 'event', e.event_id, e.occurred_at,
             -- still needed by another task that is not archived yet
             exists (select 1 from public.timelines u
                      where u.timeline_id <> v_run.timeline_id
                        and private.event_in_task(u.timeline_id,
                              u.start_date::timestamp at time zone 'Asia/Kolkata',
                              (u.end_date + 1)::timestamp at time zone 'Asia/Kolkata',
                              e.occurred_at, e.user_id, e.payload))
        from public.event_log e
       where e.occurred_at >= v_run.scan_at and e.occurred_at <= v_last_at
         and (e.occurred_at, e.event_id) > (v_run.scan_at, coalesce(v_run.scan_id, '00000000-0000-0000-0000-000000000000'::uuid))
         and (e.occurred_at, e.event_id) <= (v_last_at, v_last_id)
         and private.event_in_task(v_run.timeline_id, v_run.window_from, v_run.window_to,
                                   e.occurred_at, e.user_id, e.payload)
      on conflict do nothing;
    end if;

    if v_seen < 2000 then
      update private.archive_runs r set snapshot_done = true,
             scan_at = coalesce(v_last_at, r.scan_at), scan_id = coalesce(v_last_id, r.scan_id),
             counts = (select jsonb_build_object(
                 'participants', (select count(*) from private.timeline_people(v_run.timeline_id)),
                 'submissions',  count(*) filter (where i.kind = 'submission'),
                 'lines',        (select count(*) from public.submission_lines l
                                   join private.archive_items s on s.item_id = l.submission_id
                                  where s.run_id = p_run_id and s.kind = 'submission'),
                 'events',       count(*) filter (where i.kind = 'event'),
                 'events_kept',  count(*) filter (where i.kind = 'event' and i.keep))
               from private.archive_items i where i.run_id = p_run_id)
       where r.run_id = p_run_id
      returning * into v_run;
    else
      update private.archive_runs r set scan_at = v_last_at, scan_id = v_last_id
       where r.run_id = p_run_id;
    end if;
  end if;

  select count(*) into v_events from private.archive_items i where i.run_id = p_run_id and i.kind = 'event';
  return private.result(true, case when v_run.snapshot_done then 'collected' else 'collecting' end, 'OK',
    jsonb_build_object('done', v_run.snapshot_done, 'events', v_events, 'counts', v_run.counts));
end;
$$;


-- The file's contents. p_part: 'summary' (once), then 'entries' and
-- 'events' page by page (p_offset = rows already received; 500 entries
-- or 1,000 events a page).
create or replace function public.admin_archive_get(p_token text, p_run_id uuid, p_part text, p_offset integer default 0)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_run     private.archive_runs;
  v_rows    jsonb;
  v_n       integer;
  v_t       jsonb;
begin
  v_session := private.require_admin(p_token, true);
  if v_session is null then
    return private.result(false, 'not_head_admin', 'Only the head admin can archive a task.');
  end if;
  select * into v_run from private.archive_runs r where r.run_id = p_run_id and r.deleted_at is null;
  if v_run.run_id is null or not v_run.snapshot_done then
    return private.result(false, 'not_ready', 'This archive is not ready. Please start again.');
  end if;
  p_offset := greatest(coalesce(p_offset, 0), 0);

  if p_part = 'summary' then
    select jsonb_build_object(
             'category', c.category_name, 'title', ti.title_name,
             'start_date', t.start_date, 'end_date', t.end_date,
             'target_points', t.target_points, 'max_submissions_per_day', t.max_submissions_per_day,
             'backdate_entry_allowed', t.backdate_entry_allowed, 'lock_date', t.lock_date,
             'recalc_on_change', t.recalc_on_change,
             'entry_types', (select coalesce(jsonb_agg(jsonb_build_object('name', e.entry_type_name, 'points', tp.points_per_unit)
                                                       order by e.entry_type_name), '[]'::jsonb)
                               from public.timeline_points tp join public.entry_types e using (entry_type_id)
                              where tp.timeline_id = t.timeline_id))
      into v_t
      from public.timelines t join public.titles ti on ti.title_id = t.title_id
      join public.categories c on c.category_id = ti.category_id
     where t.timeline_id = v_run.timeline_id;

    select coalesce(jsonb_agg(p order by (p->>'total_points')::numeric desc, p->>'user_name'), '[]'::jsonb) into v_rows
      from (select jsonb_build_object(
                     'user_name', u.user_name, 'email', u.email, 'status', coalesce(u.status, 'empty'),
                     'label', private.admin_label(u.role, u.profile),
                     'whatsapp_group', u.profile->>'whatsapp_group', 'whatsapp_name', u.profile->>'whatsapp_name',
                     'joined_at', (select en.pledged_at from public.enrollments en
                                    where en.user_id = u.user_id and en.timeline_id = v_run.timeline_id),
                     'total_points', pr.total_points,
                     'reached_on', pr.reached_on,
                     'entries', pr.submissions) as p
              from private.timeline_progress(v_run.timeline_id) pr
              join public.users u on u.user_id = pr.user_id) x;

    return private.result(true, 'summary', 'OK', jsonb_build_object(
      'task', v_t, 'task_label', v_run.task_label, 'people', v_rows, 'counts', v_run.counts,
      'window_from', v_run.window_from, 'window_to', v_run.window_to,
      'made_by', (select user_name || ' (' || email || ')' from public.users where user_id = v_session.user_id),
      'made_at', now()));

  elsif p_part = 'entries' then
    select coalesce(jsonb_agg(r order by r->>'k'), '[]'::jsonb), count(*) into v_rows, v_n
      from (select jsonb_build_object(
                     'k', to_char(i.sort_at, 'YYYYMMDDHH24MISSUS') || i.item_id,
                     'user_name', u.user_name, 'email', u.email,
                     'chosen_date', s.chosen_date, 'chosen_time', s.chosen_time,
                     'received_at', s.received_at,
                     'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                                 'type', e.entry_type_name, 'count', l.count,
                                 'points', l.points_at_submit, 'detail', l.detail) order by e.entry_type_name), '[]'::jsonb)
                                 from public.submission_lines l join public.entry_types e using (entry_type_id)
                                where l.submission_id = s.submission_id)) as r
              from (select it.item_id, it.sort_at from private.archive_items it   -- this page, by the index
                     where it.run_id = p_run_id and it.kind = 'submission'
                     order by it.sort_at, it.item_id
                     offset p_offset limit 500) i
              join public.submissions s on s.submission_id = i.item_id
              join public.users u on u.user_id = s.user_id) x;
    update private.archive_runs r set served_submissions = greatest(r.served_submissions, p_offset + v_n)
     where r.run_id = p_run_id;
    return private.result(true, 'entries', 'OK', jsonb_build_object('rows', v_rows, 'more', v_n = 500));

  elsif p_part = 'events' then
    select coalesce(jsonb_agg(r order by r->>'k'), '[]'::jsonb), count(*) into v_rows, v_n
      from (select jsonb_build_object(
                     'k', to_char(e.occurred_at, 'YYYYMMDDHH24MISSUS') || e.event_id,
                     'at', to_char(e.occurred_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI:SS'),
                     'who', case when u.user_id is null then null
                                 else u.user_name || ' (' || u.email || ')' end,
                     'label', case when u.role in ('admin', 'head_admin') then private.admin_label(u.role, u.profile) end,
                     'source', e.source, 'event', e.event_type, 'target', e.target,
                     'affected', private.describe_target(e.target, e.payload),
                     'outcome', e.outcome, 'error_code', e.error_code, 'error_message', e.error_message,
                     'session', e.session_id, 'seq', e.seq, 'payload', e.payload) as r
              from (select it.item_id from private.archive_items it   -- this page, by the index
                     where it.run_id = p_run_id and it.kind = 'event'
                     order by it.sort_at, it.item_id
                     offset p_offset limit 1000) i
              join public.event_log e on e.event_id = i.item_id
              left join public.users u on u.user_id = e.user_id) x;
    update private.archive_runs r set served_events = greatest(r.served_events, p_offset + v_n)
     where r.run_id = p_run_id;
    return private.result(true, 'events', 'OK', jsonb_build_object('rows', v_rows, 'more', v_n = 1000));
  end if;

  return private.result(false, 'bad_part', 'Unknown part.');
end;
$$;


-- Removes the next piece: log events first (up to 5,000), then entries
-- (500 at a time), then the joins, points and the timeline itself.
create or replace function public.admin_archive_delete(p_token text, p_run_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.sessions;
  v_run     private.archive_runs;
  v_subs    integer;
  v_events  integer;
  v_n       integer;
begin
  v_session := private.require_admin(p_token, true);
  if v_session is null then
    return private.result(false, 'not_head_admin', 'Only the head admin can archive a task.');
  end if;
  select * into v_run from private.archive_runs r where r.run_id = p_run_id and r.deleted_at is null for update;
  if v_run.run_id is null or not v_run.snapshot_done then
    return private.result(false, 'not_ready', 'This archive is not ready. Please start again.');
  end if;

  select count(*) filter (where kind = 'submission'), count(*) filter (where kind = 'event')
    into v_subs, v_events from private.archive_items where run_id = p_run_id;
  -- Nothing is removed until the whole file has been handed over.
  if v_run.served_submissions < (v_run.counts->>'submissions')::int
     or v_run.served_events < (v_run.counts->>'events')::int then
    return private.result(false, 'not_downloaded', 'Download the archive file first.');
  end if;

  with batch as (
    select i.item_id from private.archive_items i
     where i.run_id = p_run_id and i.kind = 'event' and not i.keep limit 5000
  ), gone as (
    delete from public.event_log e using batch b where e.event_id = b.item_id returning e.event_id
  )
  delete from private.archive_items i using batch b
   where i.run_id = p_run_id and i.kind = 'event' and i.item_id = b.item_id;
  get diagnostics v_n = row_count;
  if v_n > 0 then
    return private.result(true, 'removing', 'Removing the log.', jsonb_build_object('done', false));
  end if;

  with batch as (
    select i.item_id from private.archive_items i
     where i.run_id = p_run_id and i.kind = 'submission' limit 500
  ), gone as (
    delete from public.submissions s using batch b where s.submission_id = b.item_id returning s.submission_id
  )
  delete from private.archive_items i using batch b
   where i.run_id = p_run_id and i.kind = 'submission' and i.item_id = b.item_id;
  get diagnostics v_n = row_count;
  if v_n > 0 then
    return private.result(true, 'removing', 'Removing entries.', jsonb_build_object('done', false));
  end if;

  -- Last piece: anything sent to this timeline after the archive began
  -- would block it, so check before removing the timeline itself.
  if exists (select 1 from public.submissions s where s.timeline_id = v_run.timeline_id) then
    return private.result(false, 'changed', 'New entries arrived for this task. Please start the archive again.');
  end if;
  delete from public.enrollments where timeline_id = v_run.timeline_id;
  delete from public.timeline_points where timeline_id = v_run.timeline_id;
  delete from public.timelines where timeline_id = v_run.timeline_id;
  delete from private.archive_items where run_id = p_run_id;   -- only events another task still needs
  update private.archive_runs set deleted_at = now() where run_id = p_run_id;

  perform private.log_event(v_session.session_id, v_session.user_id, 'server', 'admin_archive_delete',
    v_run.timeline_id::text,
    jsonb_build_object('affected', 'Task: ' || v_run.task_label, 'counts', v_run.counts), 'ok');
  return private.result(true, 'archived', 'Archived and removed from the database.', jsonb_build_object('done', true));
end;
$$;


-- ---------------------------------------------------------------------
-- Run once, by hand, in the SQL Editor, to make the first head admin
-- (after they have signed up on the admin page). Not callable from
-- the browser.
--   select private.make_head_admin('their@email.com');
-- ---------------------------------------------------------------------
create or replace function private.make_head_admin(p_email text)
returns text
language plpgsql
set search_path = ''
as $$
begin
  update public.users
     set role = 'user'
   where role = 'head_admin';

  update public.users
     set role = 'head_admin', status = 'approved', approved_at = now()
   where email = lower(trim(p_email)) and pin_hash is not null;

  if not found then
    raise exception 'No user with that email and a PIN. Sign up on the admin page first.';
  end if;

  perform private.log_event(null, null, 'server', 'make_head_admin', lower(trim(p_email)), null, 'ok');
  return 'Head admin is now ' || lower(trim(p_email));
end;
$$;


-- ---------------------------------------------------------------------
-- Run by hand in the SQL Editor: a new PIN for anyone
--
-- The admin page deliberately cannot touch the head admin, so this is
-- how the head admin gets back in after forgetting their PIN. It also
-- works for anyone else (for example, every admin locked out at once).
--
-- What it does: makes a new PIN, stores only its hash, clears
-- the 3-try lock, signs the person out everywhere, logs the reset
-- (never the PIN), and shows the new PIN once in the result.
--
-- Use:
--   select private.reset_pin_by_sql('their@email.com');
-- Copy the PIN from the result and send it to them personally.
-- Do not save that query, since its result shows the PIN.
-- ---------------------------------------------------------------------
create or replace function private.reset_pin_by_sql(p_email text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_user  public.users;
  v_pin   text;
begin
  select u.* into v_user from public.users u where u.email = v_email for update;

  if not found then
    raise exception 'No user with the email %', v_email;
  end if;

  -- Only pending or approved users hold a PIN. Rejected, blocked and
  -- empty users must go through the admin page's status actions first.
  if coalesce(v_user.status, '') not in ('pending', 'approved') then
    raise exception 'Status is "%": a PIN can be reset only for pending or approved users',
      coalesce(v_user.status, 'empty');
  end if;

  v_pin := private.generate_pin();

  update public.users
     set pin_hash = extensions.crypt(v_pin, extensions.gen_salt('bf', 8)),
         failed_tries = 0,
         locked = false
   where user_id = v_user.user_id;

  perform private.end_user_sessions(v_user.user_id);

  perform private.log_event(null, v_user.user_id, 'server', 'reset_pin_by_sql',
    v_user.user_id::text, jsonb_build_object('email', v_email, 'role', v_user.role), 'ok');

  return 'New PIN for ' || v_email || ': ' || v_pin || '   (shown once; send it personally)';
end;
$$;



-- ---------------------------------------------------------------------
-- No JIT compiling inside our functions. Postgres may decide to compile
-- a query to machine code when it guesses the query is big; for these
-- small queries that takes longer than the query itself (the admin user
-- list went from 0.01 s to 0.4 s with it), and every call from the
-- site has only 3 seconds.
-- ---------------------------------------------------------------------
do $$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public', 'private') and p.prokind = 'f'
  loop
    execute format('alter function %s set jit = off', f);
  end loop;
end;
$$;


-- ---------------------------------------------------------------------
-- Permissions
-- ---------------------------------------------------------------------
revoke execute on all functions in schema public  from public, anon, authenticated;
revoke execute on all functions in schema private from public, anon, authenticated;

grant execute on function public.gate_check(text)                                  to anon, authenticated;
grant execute on function public.sign_up(text, text, text)                         to anon, authenticated;
grant execute on function public.sign_in(text, text, text)                         to anon, authenticated;
grant execute on function public.sign_out(text)                                    to anon, authenticated;
grant execute on function public.log_events(text, jsonb)                           to anon, authenticated;
grant execute on function public.get_home(text)                                    to anon, authenticated;
grant execute on function public.get_task_options(text, uuid)                      to anon, authenticated;
grant execute on function public.submit(text, uuid, date, time, jsonb)             to anon, authenticated;
grant execute on function public.get_history(text, uuid)                           to anon, authenticated;
grant execute on function public.get_preferences(text)                             to anon, authenticated;
grant execute on function public.set_background(text, text)                        to anon, authenticated;
grant execute on function public.save_profile(text, text, text)                    to anon, authenticated;
grant execute on function public.list_joinable(text)                               to anon, authenticated;
grant execute on function public.enroll(text, uuid, boolean, boolean)              to anon, authenticated;
grant execute on function public.save_greeting(text, text)                         to anon, authenticated;
grant execute on function public.get_default_background()                          to anon, authenticated;

grant execute on function public.admin_sign_up(text, text, text)                   to anon, authenticated;
grant execute on function public.admin_sign_in(text, text, text)                   to anon, authenticated;
grant execute on function public.admin_list_users(text, text)                      to anon, authenticated;
grant execute on function public.admin_set_status(text, uuid, text, text)          to anon, authenticated;
grant execute on function public.admin_reset_pin(text, uuid)                       to anon, authenticated;
grant execute on function public.admin_get_config(text)                            to anon, authenticated;
grant execute on function public.admin_save_category(text, uuid, text)             to anon, authenticated;
grant execute on function public.admin_save_title(text, uuid, uuid, text)          to anon, authenticated;
grant execute on function public.admin_save_entry_type(text, uuid, text)           to anon, authenticated;
grant execute on function public.admin_save_timeline(text, uuid, uuid, date, date, numeric, integer, boolean, date, boolean) to anon, authenticated;
grant execute on function public.admin_set_timeline_points(text, uuid, jsonb)      to anon, authenticated;
grant execute on function public.admin_overview(text, uuid)                        to anon, authenticated;
grant execute on function public.admin_list_entries(text, uuid[], uuid)            to anon, authenticated;
grant execute on function public.admin_delete_entries(text, uuid[])                to anon, authenticated;
grant execute on function public.admin_event_log(text, uuid, uuid, timestamptz, timestamptz, integer) to anon, authenticated;
grant execute on function public.admin_delete_category(text, uuid)                 to anon, authenticated;
grant execute on function public.admin_delete_title(text, uuid)                    to anon, authenticated;
grant execute on function public.admin_delete_timeline(text, uuid)                 to anon, authenticated;
grant execute on function public.admin_delete_entry_type(text, uuid)               to anon, authenticated;
grant execute on function public.admin_get_theme(text)                             to anon, authenticated;
grant execute on function public.admin_set_theme(text, text)                       to anon, authenticated;
grant execute on function public.admin_set_default_theme(text, text)               to anon, authenticated;
grant execute on function public.admin_set_role(text, uuid, boolean)               to anon, authenticated;
grant execute on function public.admin_storage(text)                               to anon, authenticated;
grant execute on function public.admin_archive_start(text, uuid)                   to anon, authenticated;
grant execute on function public.admin_archive_step(text, uuid)                    to anon, authenticated;
grant execute on function public.admin_archive_get(text, uuid, text, integer)      to anon, authenticated;
grant execute on function public.admin_archive_delete(text, uuid)                  to anon, authenticated;
