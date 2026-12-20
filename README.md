# Nikunj Marg

A private, phone-first portal where sadhaks record their daily naam jap, and a separate admin
portal to run it. Back end: Supabase (Postgres functions only, free plan). Front end: plain
HTML, CSS and JavaScript, hosted on GitHub Pages from the `docs` folder.

```
docs/   the website (GitHub Pages serves this folder)
        index.html  sadhak portal  → share with sadhaks, with the gate passphrase
        admin.html  admin portal   → share only with admins, with the admin password
sql/    run in the Supabase SQL Editor, in order, once, on a new project
```

## Database: run once, in order

| File | What it adds |
| --- | --- |
| `sql/01_tables.sql` | The 12 tables, their rules, and the lockdown (no table is reachable from a browser) |
| `sql/02_auth.sql` | Gate, sign-up, sign-in, sessions, event log |
| `sql/03_participant.sql` | Everything a sadhak can see and do |
| `sql/04_admin.sql` | Everything the admin portal can do (including archiving ended tasks), and the final permissions |
| `sql/05_jobs.sql` | Clock jobs (pg_cron): purge of rejected users after 15 days, idle-session cleanup |
| `sql/check_setup.sql` | Read-only: shows OK / FIX for each part of the setup |

`04_admin.sql` sets the permissions for every function. If any of 02, 03 or 04 is run again
later, run `04_admin.sql` again last.

## Secrets: set in the SQL Editor (never save these queries)

```sql
select private.set_secret('gate_passphrase', 'your gate phrase');
select private.set_secret('admin_password',  'your admin password');
```

## Head admin

1. Open `admin.html` → **Request access** → save the PIN shown.
2. SQL Editor: `select private.make_head_admin('your@email.com');`
3. Sign in on `admin.html`.

Forgotten PIN (anyone, including the head admin), in the SQL Editor:
`select private.reset_pin_by_sql('their@email.com');` (do not save it; the result shows the PIN).

## Connect the site

In `docs/js/config.js` set `SUPABASE_URL` and `SUPABASE_KEY` (the **publishable** key,
`sb_publishable_…`). Both are public by design. Never put the database password, a secret key,
the gate passphrase or the admin password in any file here.

## Try it on a computer

```bash
cd docs
python3 -m http.server 8000
```
Sadhak portal: http://localhost:8000 · Admin portal: http://localhost:8000/admin.html

## Host it (GitHub Pages)

Repository → Settings → Pages → Build and deployment → Source: **Deploy from a branch**,
Branch: `main`, Folder: `/docs` → Save. The site appears at
`https://<your-user>.github.io/<repository>/` (admin portal: add `admin.html`).

## Keeping the database small

The free plan allows 500 MB. When a task has ended, the head admin opens **Progress** in the admin
portal, picks the task, and uses **Archive this task**: it downloads everything about the task
(progress, every entry, and the activity log for its dates) as a Markdown file or a web page, then
removes it from the database. The meter at the top of Progress shows the size.

© 2026. All rights reserved.

No license is granted to copy, modify, distribute, or otherwise use this work without prior written permission.
