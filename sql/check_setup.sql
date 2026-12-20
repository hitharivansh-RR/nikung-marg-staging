-- =====================================================================
-- check_setup.sql  —  Read-only checks after setup. Changes nothing.
-- Paste into the Supabase SQL Editor and run. Each row says OK or what
-- to fix. Safe to run any time (it shows no secrets, PINs or hashes).
-- =====================================================================
with checks(n, item, ok, detail) as (
  values
  (1, '12 tables in public',
     (select count(*) from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE') = 12,
     (select count(*)::text from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE') || ' found'),
  (2, 'Row Level Security on every table',
     not exists (select 1 from pg_class c join pg_namespace s on s.oid = c.relnamespace
                  where s.nspname in ('public', 'private') and c.relkind = 'r' and not c.relrowsecurity),
     'tables without RLS: ' || coalesce((select string_agg(c.relname, ', ') from pg_class c join pg_namespace s on s.oid = c.relnamespace
                  where s.nspname in ('public', 'private') and c.relkind = 'r' and not c.relrowsecurity), 'none')),
  (3, 'Browser cannot read or write any table',
     not exists (select 1 from information_schema.role_table_grants
                  where grantee in ('anon', 'authenticated') and table_schema in ('public', 'private')),
     'grants found: ' || (select count(*)::text from information_schema.role_table_grants
                  where grantee in ('anon', 'authenticated') and table_schema in ('public', 'private'))),
  (4, 'Browser can run exactly the 44 page functions',
     (select count(*) from pg_proc p join pg_namespace s on s.oid = p.pronamespace
       where s.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute')) = 44,
     (select count(*)::text from pg_proc p join pg_namespace s on s.oid = p.pronamespace
       where s.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute')) || ' callable'),
  (5, 'Browser can run nothing in private',
     not exists (select 1 from pg_proc p join pg_namespace s on s.oid = p.pronamespace
                  where s.nspname = 'private' and has_function_privilege('anon', p.oid, 'execute')),
     ''),
  (6, 'Gate passphrase is set',
     exists (select 1 from private.app_secrets where secret_name = 'gate_passphrase'),
     'run: select private.set_secret(''gate_passphrase'', ''…'');'),
  (7, 'Admin password is set',
     exists (select 1 from private.app_secrets where secret_name = 'admin_password'),
     'run: select private.set_secret(''admin_password'', ''…'');'),
  (8, 'A head admin exists',
     exists (select 1 from public.users where role = 'head_admin' and status = 'approved'),
     'sign up on admin.html, then run private.make_head_admin(''email'')'),
  (9, 'Both clock jobs are scheduled (pg_cron)',
     case when exists (select 1 from pg_extension where extname = 'pg_cron')
          then (xpath('/row/c/text()', query_to_xml(
                 'select count(*) as c from cron.job where jobname in (''purge-rejected-users'', ''timeout-idle-sessions'') and active',
                 false, true, '')))[1]::text::int = 2
          else false end,
     'run 05_jobs.sql'),
  (10, 'Database size (free plan: 500 MB)',
     pg_database_size(current_database()) < 400 * 1024 * 1024,
     pg_size_pretty(pg_database_size(current_database())))
)
select n, item, case when ok then 'OK' else 'FIX' end as result, case when ok then '' else detail end as what_to_do
  from checks order by n;
