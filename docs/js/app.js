// =====================================================================
// app.js — the sadhak's page.
//
// Screens: gate (doors) → (sign up → PIN) / sign in → "Entering Nikunj"
// → choose your place (first time) → home → task (enter jap, confirm,
// celebrate, history). The background drawer and "just the picture"
// view are available on every signed-in screen.
//
// What lives where:
//   passphrase  memory only, until sign-in succeeds (never stored)
//   token       sessionStorage: survives switching apps and refreshes,
//               gone when the tab is closed. The server ends it after
//               20 minutes without activity.
// =====================================================================
(function () {
  const { esc, $, $all, toast, confirmModal, pinBoxes, istParts, prettyDate } = UI;
  const { formatIN, wordsIN, digitsOnly } = NUM;
  const LARGE = window.APP_CONFIG.LARGE_COUNT_CONFIRM;
  const TOKEN_KEY = 'nikunj_token';

  const state = { passphrase: null, home: null, emailForSignIn: '', recent: [], prefs: {} };
  const main = $('#main');

  const getToken = () => sessionStorage.getItem(TOKEN_KEY);
  const setToken = (t) => (t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY));
  API.setTokenGetter(getToken);

  // Log every tap on an element that carries data-log="name", with the
  // words on it and the screen it was on, so the log reads as an action.
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-log]');
    if (!el) return;
    const words = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const head = document.querySelector('#main h1, #main h2');
    API.track('click', el.getAttribute('data-log'), {
      label: words || null,
      screen: head ? head.textContent.replace(/\s+/g, ' ').trim().slice(0, 60) : null
    });
  }, true);   // capture: note the screen before the tap changes it

  // Any reply saying the session is no longer valid sends the person
  // back to sign in (or to the gate, if the passphrase is gone).
  function handleSessionLost(res) {
    if (res && res.code === 'session_invalid') {
      setToken(null);
      UI.reloadWithNotice('Your session ended. Please sign in again.');
      return true;
    }
    return false;
  }

  // The top bar: "Nikunj Marg" on the left, or a back button on inner
  // screens; the three tools (signed in only) on the right.
  let backFn = null;
  function showChrome(signedIn, back) {
    $('#topbar').classList.remove('hidden');
    ['#logout-btn', '#bg-btn', '#view-btn', '#app-version'].forEach((id) => $(id).classList.toggle('hidden', !signedIn));
    backFn = back || null;
    $('#back-btn').classList.toggle('hidden', !backFn);
    $('#brand').classList.toggle('hidden', !!backFn);
    window.scrollTo(0, 0);
  }
  $('#back-btn').addEventListener('click', () => { if (backFn) backFn(); });

  // ===================================================================
  // GATE
  // ===================================================================
  function showGate() {
    const gate = $('#gate');
    THEME.apply(window.APP_CONFIG.DEFAULT_BACKGROUND);   // ready behind the doors
    gate.classList.remove('hidden', 'open', 'fade');
    $('#topbar').classList.add('hidden');
    main.innerHTML = '';
    $('#gate-phrase').value = '';
    setTimeout(() => $('#gate-phrase').focus(), 50);
    // Ask again: the head admin may have changed it while this tab was open.
    fetchDefault().then(() => { if (!getToken()) THEME.apply(window.APP_CONFIG.DEFAULT_BACKGROUND); });
  }

  $('#gate-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const phrase = $('#gate-phrase').value;
    $('#gate-error').textContent = '';
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    const res = await API.call('gate_check', { p_passphrase: phrase });
    btn.disabled = false;
    if (!res.ok) {
      $('#gate-error').textContent = res.message;
      const form = $('#gate-form');
      form.classList.remove('shake'); void form.offsetWidth; form.classList.add('shake');
      return;
    }
    state.passphrase = phrase;
    const gate = $('#gate');
    // Doors swing open (1.7s); light pours out and fills the screen
    // (starts at 0.9s, full by 2.3s); then the light fades away to
    // reveal the Nikunj and the welcome card.
    gate.classList.add('open');
    showWelcome();
    setTimeout(() => gate.classList.add('fade'), 2300);
    setTimeout(() => { gate.classList.add('hidden'); gate.classList.remove('open', 'fade'); }, 3300);
  });

  // ===================================================================
  // WELCOME: first time, or returning
  // ===================================================================
  function showWelcome() {
    showChrome(false);
    main.innerHTML = `
      ${UI.hero('<h1>Radhe Radhe</h1><p class="sub">Welcome to Nikunj Marg. Sign in to begin your journey.</p>')}
      <div class="card">
        <div class="btn-row" style="margin-top:0">
          <button class="btn primary block" id="go-signin" data-log="welcome_signin">I have my PIN</button>
          <button class="btn ghost block" id="go-signup" data-log="welcome_signup">I'm here for the first time</button>
        </div>
      </div>`;
    $('#go-signin').addEventListener('click', showSignIn);
    $('#go-signup').addEventListener('click', showSignUp);
  }

  // ===================================================================
  // SIGN UP: email (typed twice) + name → PIN shown once
  // ===================================================================
  function showSignUp() {
    showChrome(false, showWelcome);
    main.innerHTML = `
      ${UI.hero('<h1>Find your place</h1><p class="sub">Only your email and name are needed now.</p>')}
      <form class="card" id="signup-form" novalidate>
        <label for="su-email" style="margin-top:0">Email</label>
        <input id="su-email" type="email" autocomplete="email" autocapitalize="none" inputmode="email" required value="${esc(state.emailForSignIn)}">
        <label for="su-email2">Type your email again</label>
        <input id="su-email2" type="email" autocomplete="off" autocapitalize="none" inputmode="email" required>
        <label for="su-name">Your name</label>
        <input id="su-name" type="text" autocomplete="name" maxlength="100" required>
        <div class="field-error" id="su-error"></div>
        <button class="btn primary block" type="submit" data-log="signup_submit">Continue</button>
      </form>`;
    $('#signup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = $('#su-email').value.trim().toLowerCase();
      const email2 = $('#su-email2').value.trim().toLowerCase();
      const name = $('#su-name').value.trim();
      const err = $('#su-error');
      err.textContent = '';
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { err.textContent = 'Please enter a valid email.'; return; }
      if (email !== email2) { err.textContent = 'The two emails do not match.'; return; }
      if (!name) { err.textContent = 'Please enter your name.'; return; }

      const sure = await confirmModal({
        title: 'Is this right?',
        bodyHtml: `<p>Email: <b>${esc(email)}</b><br>Name: <b>${esc(name)}</b></p>
                   <p class="muted">Your PIN will be tied to this email.</p>`,
        confirmText: 'Yes, create my PIN'
      });
      if (!sure) return;

      const res = await API.call('sign_up', { p_passphrase: state.passphrase, p_email: email, p_user_name: name });
      if (!res.ok) {
        if (res.code === 'gate_denied') { showGate(); return; }
        err.textContent = res.message;
        if (res.code === 'account_unavailable') {
          // Greyed out until the email is changed.
          const btn = $('#signup-form button[type=submit]');
          btn.disabled = true;
          const reopen = () => { btn.disabled = false; err.textContent = ''; };
          $('#su-email').addEventListener('input', reopen, { once: true });
          $('#su-email2').addEventListener('input', reopen, { once: true });
        }
        return;
      }
      state.emailForSignIn = email;
      showPin(res.data.pin, res.message);
    });
  }

  function showPin(pin, message) {
    showChrome(false);
    main.innerHTML = `
      ${UI.hero('<h1>Your PIN</h1><p class="sub">It is shown only this once.</p>')}
      <div class="card">
        <div class="banner warn" style="margin-top:0"><b>Save this PIN somewhere safe now.</b> You will need it every time you come here to enter your jap. It will not be shown again.</div>
        <div class="pin-reveal" aria-label="Your PIN">${esc(pin)}</div>
        <p class="muted">${esc(message)}</p>
        <label class="check-row"><input type="checkbox" id="pin-saved"> I have saved my PIN</label>
        <div class="btn-row"><button class="btn primary block" id="pin-continue" disabled data-log="pin_saved_continue">Continue to sign in</button></div>
      </div>`;
    $('#pin-saved').addEventListener('change', (e) => { $('#pin-continue').disabled = !e.target.checked; });
    $('#pin-continue').addEventListener('click', showSignIn);
  }

  // ===================================================================
  // SIGN IN: email + 6 PIN boxes
  // ===================================================================
  const STOP_CODES = ['account_locked', 'account_unavailable', 'needs_new_pin'];
  function showSignIn() {
    if (!state.passphrase) { showGate(); return; }
    showChrome(false, showWelcome);
    main.innerHTML = `
      ${UI.hero('<h1>Welcome back</h1><p class="sub">Sign in with your email and PIN.</p>')}
      <form class="card" id="signin-form" novalidate>
        <label for="si-email" style="margin-top:0">Email</label>
        <input id="si-email" type="email" autocomplete="email" autocapitalize="none" inputmode="email" required value="${esc(state.emailForSignIn)}">
        <label>PIN</label>
        <div id="si-pin"></div>
        <div class="field-error" id="si-error"></div>
        <div id="si-banner"></div>
        <button class="btn primary block" type="submit" data-log="signin_submit">Sign in</button>
      </form>`;
    const err = $('#si-error');
    const pin = pinBoxes($('#si-pin'), (m) => { err.textContent = m; });
    const submitBtn = $('#signin-form button[type=submit]');
    let stopped = null;      // the email that got a final answer
    // A different email (someone else on the same phone) opens it again.
    $('#si-email').addEventListener('input', () => {
      if (!stopped) return;
      const same = $('#si-email').value.trim().toLowerCase() === stopped;
      pin.setDisabled(same); submitBtn.disabled = same;
      if (!same) $('#si-banner').innerHTML = '';
    });
    $('#signin-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      $('#si-banner').innerHTML = '';
      const email = $('#si-email').value.trim().toLowerCase();
      const code = pin.value();
      if (code.length !== 6) { err.textContent = 'Enter all 6 PIN characters.'; return; }
      const res = await API.call('sign_in', { p_passphrase: state.passphrase, p_email: email, p_pin: code });
      if (!res.ok) {
        if (res.code === 'gate_denied') { showGate(); return; }
        if (STOP_CODES.includes(res.code)) {
          // Locked, rejected, blocked or PIN deleted: more tries can't help,
          // so the PIN boxes and the button are greyed out for this email.
          $('#si-banner').innerHTML = `<div class="banner bad">${esc(res.message)}</div>
            ${res.code === 'needs_new_pin' ? '<button class="btn ghost block" type="button" id="si-new-pin" style="margin:12px 0 18px">Create a new PIN</button>' : ''}`;
          if (res.code === 'needs_new_pin') {
            $('#si-new-pin').addEventListener('click', () => { state.emailForSignIn = email; showSignUp(); });
          }
          stopped = email;
          pin.setDisabled(true);
          submitBtn.disabled = true;
        } else {
          err.textContent = res.message;
          pin.clear();
        }
        return;
      }
      setToken(res.data.token);
      state.passphrase = null;          // no longer needed in memory
      state.emailForSignIn = email;
      API.track('app_version', window.APP_VERSION, { portal: 'sadhak' });
      enterNikunj();
    });
  }

  // ===================================================================
  // HOME: date, welcome, the jaikara, then the tasks
  // ===================================================================
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  // "2026-12-03" → "Thursday, 3 December"
  function longDate(iso) {
    const [y, m, d] = String(iso).split('-').map(Number);
    if (!y || !m || !d) return '';
    return `${DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}, ${d} ${MONTHS[m - 1]}`;
  }
  const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

  async function showHome() {
    showChrome(true);
    main.innerHTML = '<p class="muted on-photo">Loading…</p>';
    const res = await API.call('get_home', { p_token: getToken() });
    if (handleSessionLost(res)) return;
    if (!res.ok) { main.innerHTML = `<div class="card">${esc(res.message)}</div>`; return; }
    state.home = res.data;
    const d = res.data;

    // By dates, against today (IST):
    //   Your tasks = running now (started, not yet ended)
    //   Upcoming   = start date still ahead
    //   Earlier    = end date already passed
    const today = d.today || istParts().date;
    const upcoming = d.tasks.filter((t) => t.start_date > today)
      .sort((a, b) => a.start_date.localeCompare(b.start_date));
    const past = d.tasks.filter((t) => t.end_date < today)
      .sort((a, b) => b.end_date.localeCompare(a.end_date));
    const open = d.tasks.filter((t) => t.start_date <= today && t.end_date >= today);
    const approved = d.status === 'approved';

    main.innerHTML = `
      ${UI.hero(`
        <div class="date">${esc(longDate(today))}</div>
        <h1 class="welcome">Welcome, ${esc(firstName(d.user_name))}!</h1>
        <div class="jaikara">
          <p id="greet-text" tabindex="0" title="Double-tap to change">${esc(greetingFor(d.user_name))}</p>
          <form id="greet-form" class="hidden" novalidate>
            <label for="greet-input" class="hidden">Your jaikara</label>
            <input id="greet-input" type="text" autocomplete="off" enterkeyhint="done">
            <div class="field-error" id="greet-error"></div>
            <div class="btn-row">
              <button type="button" class="btn ghost small" id="greet-default">Use default</button>
              <button type="submit" class="btn primary small">Save</button>
            </div>
          </form>
        </div>
        <div class="hint" id="greet-hint">Double-tap to change your jaikara</div>`, 58)}
      <div class="d-body">
        ${approved ? '' : '<div class="note-amber">Waiting for approval. You can still enter your jap.</div>'}
        <div class="sec-head">
          <h2>Your tasks</h2>
          <span class="status-pill ${approved ? 'approved' : 'pending'}">${approved ? 'Approved' : 'Pending'}</span>
        </div>
        ${open.length ? open.map(taskCard).join('') : '<p class="muted" style="margin:0">You have no task open today.</p>'}
        ${upcoming.map((t) => slimRow(t, 'upcoming')).join('')}
        <button class="btn primary block" id="join-more" data-log="join_task_open">+ Join a task</button>
        ${past.length ? `<div class="sec-head" style="margin-top:10px"><h2>Earlier tasks</h2></div>${past.map((t) => slimRow(t, 'earlier')).join('')}` : ''}
      </div>`;
    $('#join-more').addEventListener('click', () => showJoin(false));

    // The jaikara: double-tap (or double-click) it, type anything —
    // Hindi, emoji, any words — and Save. "Use default" goes back to
    // Jai Jai Shri Hit Harivansh <first name> ji.
    const openGreet = (on) => {
      $('#greet-form').classList.toggle('hidden', !on);
      $('#greet-text').classList.toggle('hidden', on);
      $('#greet-hint').classList.toggle('hidden', on);
      $('#greet-error').textContent = '';
      if (on) { $('#greet-input').value = greetingFor(d.user_name); $('#greet-input').focus(); }
    };
    const saveGreet = async (value) => {
      const res = await API.call('save_greeting', { p_token: getToken(), p_greeting: value });
      if (handleSessionLost(res)) return;
      if (!res.ok) { $('#greet-error').textContent = res.message; return; }
      state.prefs.greeting = res.data.greeting;
      $('#greet-text').textContent = greetingFor(d.user_name);
      openGreet(false);
    };
    // Two taps within 350 ms count as a double-tap (phones don't all send
    // a double-click); Enter opens it from a keyboard.
    let lastTap = 0;
    const g = $('#greet-text');
    g.addEventListener('click', () => {
      const now = Date.now();
      if (now - lastTap < 350) { lastTap = 0; API.track('click', 'greeting_edit'); openGreet(true); } else lastTap = now;
    });
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter') openGreet(true); });
    $('#greet-default').addEventListener('click', () => saveGreet(null));
    $('#greet-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = $('#greet-input').value;
      // Counted as characters people see (an emoji is one), not code units.
      if ([...v.trim()].length > 80) { $('#greet-error').textContent = 'Please keep the jaikara to 80 characters.'; return; }
      saveGreet(v);
    });

    $all('[data-id]', main).forEach((btn) => btn.addEventListener('click', () => {
      const task = d.tasks.find((t) => t.timeline_id === btn.dataset.id);
      API.track('select', 'task', { timeline_id: task.timeline_id, title: task.title_name });
      showTask(task);
    }));
  }

  function progressPct(total, target) {
    // Not capped: someone past the target sees 112%, 150%… The bar and
    // the ring stay full; only the number keeps going.
    return target > 0 ? (Number(total) / Number(target)) * 100 : 0;
  }
  // "32,720 to go", or "Target reached" once there is nothing left.
  const toGo = (left) => (Number(left) > 0 ? `${formatIN(left)} to go` : 'Target reached');
  // 0.4% shows as "<1", never as a misleading 0 or 1.
  const pctLabel = (p) => (p > 0 && p < 1 ? '<1' : String(Math.floor(p)));

  // The person's own jaikara, or the default built from the first word
  // of their name.
  function greetingFor(name) {
    const own = state.prefs && state.prefs.greeting;
    if (own) return own;
    return `Jai Jai Shri Hit Harivansh ${firstName(name)} ji`.replace(/\s+/g, ' ');
  }

  // A running task: name and percentage, dates, a thin bar, points.
  function taskCard(t) {
    const pct = progressPct(t.total_points, t.target_points);
    return `
      <button class="task ${t.open_for_entry ? '' : 'closed'}" data-id="${esc(t.timeline_id)}">
        <div class="t-top"><span class="t-name">${esc(t.title_name)}</span><span class="t-pct">${pctLabel(pct)}%</span></div>
        <div class="t-dates">${prettyDate(t.start_date)} – ${prettyDate(t.end_date)}</div>
        <div class="dbar"><span style="width:${Math.min(100, pct)}%"></span></div>
        <div class="t-pts">${formatIN(t.total_points)} of ${formatIN(t.target_points)} points · ${toGo(t.points_left)}</div>
      </button>`;
  }

  // Upcoming and earlier tasks: one slim row each.
  function slimRow(t, kind) {
    const up = kind === 'upcoming';
    const pct = progressPct(t.total_points, t.target_points);
    return `
      <button class="slim" data-id="${esc(t.timeline_id)}">
        <span class="s-icon">${UI.icon(up ? 'cal' : 'done')}</span>
        <span class="s-text">
          <span class="s-label" style="display:block">${up ? 'Upcoming' : `Ended ${prettyDate(t.end_date)}`}</span>
          <span class="s-name" style="display:block">${esc(t.title_name)}${up ? ` · starts ${prettyDate(t.start_date)}` : ''}</span>
        </span>
        ${up ? '' : `<span class="s-pct">${pctLabel(pct)}%</span>`}
      </button>`;
  }

  // ===================================================================
  // TASK: the ring, "+ Add jap", past entries
  // ===================================================================
  async function showTask(task) {
    showChrome(true, showHome);
    main.innerHTML = '<p class="muted on-photo">Loading…</p>';
    const [res, hist] = await Promise.all([
      API.call('get_task_options', { p_token: getToken(), p_timeline_id: task.timeline_id }),
      API.call('get_history', { p_token: getToken(), p_timeline_id: task.timeline_id })
    ]);
    if (handleSessionLost(res) || handleSessionLost(hist)) return;
    if (!res.ok) { toast(res.message, 'error'); showHome(); return; }
    const opt = res.data;
    const today = (state.home && state.home.today) || istParts().date;
    const pct = progressPct(task.total_points, task.target_points);
    const why = opt.can_enter ? ''
      : task.start_date > today ? `Entries open on ${prettyDate(task.start_date)}.`
      : task.end_date < today ? 'This task has ended.'
      : 'This task is not open for entries right now.';

    main.innerHTML = `
      ${UI.hero(`
        <div class="eyebrow">${esc(task.category_name)}</div>
        <h1>${esc(task.title_name)}</h1>
        <div class="ring-wrap">${UI.ring(pct, 96, 6, 22)}</div>
        <div class="ring-line">${formatIN(task.total_points)} of ${formatIN(task.target_points)} points · ${toGo(task.points_left)}</div>`)}
      <div class="d-body">
        <button class="btn primary block" id="add-jap" data-log="add_jap" ${opt.can_enter ? '' : 'disabled'}>+ Add jap</button>
        ${why ? `<p class="closed-note">${esc(why)}</p>` : ''}
        <div class="card entries-card" id="history">${historyHtml(hist)}</div>
      </div>`;

    if (opt.can_enter) $('#add-jap').addEventListener('click', () => showEntry(task, opt));
    $all('.pe-toggle', main).forEach((b) => b.addEventListener('click', () => {
      const item = b.closest('.pe');
      item.classList.toggle('open');
      b.setAttribute('aria-expanded', item.classList.contains('open'));
    }));
  }

  // Past entries, newest first; tap one to see its lines.
  function historyHtml(res) {
    if (!res.ok) return `<p class="ec-empty" style="padding-top:12px">${esc(res.message)}</p>`;
    const subs = res.data.submissions;
    const head = `<div class="ec-head"><h2>Past entries</h2>
      <small>${subs.length} ${subs.length === 1 ? 'entry' : 'entries'}</small></div>`;
    if (!subs.length) return head + '<p class="ec-empty">No entries yet.</p>';
    return head + subs.map((s) => {
      const total = s.lines.reduce((a, l) => a + Number(l.points_at_submit), 0);
      return `
        <div class="pe">
          <button type="button" class="pe-toggle" aria-expanded="false">
            <span class="pe-when">
              <span class="pe-date" style="display:block">${prettyDate(s.chosen_date)}</span>
              <span class="pe-time" style="display:block">${esc(String(s.chosen_time).slice(0, 5))} IST</span>
            </span>
            <span class="pe-pts">${formatIN(total)} <small>pts</small></span>
            <span class="pe-chev">${UI.icon('chev')}</span>
          </button>
          <div class="pe-lines">
            ${s.lines.map((l) => `<div class="pe-line"><span>${esc(l.entry_type_name)}</span>
              <span>${formatIN(l.count)}</span><span>${formatIN(l.points_at_submit)} pts</span>
              ${l.detail ? `<span class="pe-words">${esc(l.detail)}</span>` : ''}</div>`).join('')}
          </div>
        </div>`;
    }).join('');
  }

  // After an entry (or to see fresh totals): load the task again.
  async function reopenTask(timelineId) {
    const res = await API.call('get_home', { p_token: getToken() });
    if (handleSessionLost(res)) return;
    const task = res.ok && res.data.tasks.find((t) => t.timeline_id === timelineId);
    if (!task) { showHome(); return; }
    state.home = res.data;
    showTask(task);
  }

  // ===================================================================
  // ENTER JAP: date, time, a count for each kind of jap
  // ===================================================================
  function showEntry(task, opt) {
    showChrome(true, () => showTask(task));
    const now = istParts();
    const defaultDate = now.date > opt.max_date ? opt.max_date : now.date;
    const pct = progressPct(task.total_points, task.target_points);
    const each = (n) => `${formatIN(n)} ${Number(n) === 1 ? 'pt' : 'pts'} each`;

    main.innerHTML = `
      ${UI.hero(`
        <div class="eyebrow">${esc(task.category_name)}</div>
        <h1>${esc(task.title_name)}</h1>
        <div class="prog-pill">${UI.ring(pct, 34, 3, 9)}
          <span>${formatIN(task.total_points)} of ${formatIN(task.target_points)} · ${toGo(task.points_left)}</span></div>`, 44)}
      <form class="card form-card" id="jap-form" novalidate>
        <div class="two-col">
          <div>
            <label for="jap-date">Date</label>
            <input id="jap-date" type="date" min="${esc(opt.min_date)}" max="${esc(opt.max_date)}" value="${esc(defaultDate)}">
          </div>
          <div>
            <label for="jap-time">Time (IST)</label>
            <input id="jap-time" type="time" value="${esc(now.time)}">
          </div>
        </div>
        <div class="field-hint">You can pick ${prettyDate(opt.min_date)} to ${prettyDate(opt.max_date)}.</div>
        <div class="field-error" id="date-error"></div>
        <p id="day-used"></p>

        ${opt.entry_types.map((t) => `
          <div class="jap-line" data-type="${esc(t.entry_type_id)}" data-ppu="${esc(t.points_per_unit)}" data-name="${esc(t.entry_type_name)}">
            <div class="head">
              <label for="c-${esc(t.entry_type_id)}">${esc(t.entry_type_name)}</label>
              <span class="pts">${each(t.points_per_unit)}</span>
            </div>
            <div class="count-row">
              <input id="c-${esc(t.entry_type_id)}" class="count" type="text" inputmode="numeric" autocomplete="off" placeholder="0">
              <span class="line-pts"></span>
            </div>
            <div class="words"></div>
            <div class="big-confirm hidden">
              <label><input type="checkbox" class="big-ok"> <span class="big-text"></span></label>
            </div>
            <input class="detail" type="text" maxlength="500" placeholder="Note (optional)">
          </div>`).join('')}

        <div class="total-box"><span>This entry</span><span><b id="entry-points">0</b> points</span></div>
        <div class="field-error" id="form-error"></div>
        <button class="btn primary block" id="jap-submit" type="submit" disabled data-log="jap_submit">Submit</button>
      </form>`;
    wireJapForm(task, opt);
  }

  function wireJapForm(task, opt) {
    const form = $('#jap-form');
    const dateEl = $('#jap-date');
    const timeEl = $('#jap-time');
    const lines = $all('.jap-line', form);

    // Submissions already made for each date (from the server).
    const usedOn = (d) => Number((opt.used_by_date || {})[d] || 0);
    const maxDay = opt.max_submissions_per_day;

    // Date and time: checked the moment they change (M20 layer 3).
    function dateProblem() {
      const d = dateEl.value;
      if (!d) return 'Please pick a date.';
      if (d < opt.min_date || d > opt.max_date)
        return `Entries are open from ${prettyDate(opt.min_date)} to ${prettyDate(opt.max_date)} for this task.`;
      // That date is full: Submit stays greyed out.
      if (usedOn(d) >= maxDay)
        return `You have made ${usedOn(d)} of ${maxDay} submissions for ${prettyDate(d)}, the most allowed for one date.`
          + (opt.min_date < opt.max_date ? ' You can pick another date.' : '');
      const now = istParts();
      if (d === now.date && timeEl.value && timeEl.value > now.time) return 'The time cannot be in the future.';
      if (!timeEl.value) return 'Please pick a time.';
      return '';
    }

    function lineValues() {
      return lines.map((line) => {
        const digits = digitsOnly($('.count', line).value);
        return {
          el: line,
          entry_type_id: line.dataset.type,
          name: line.dataset.name,
          ppu: Number(line.dataset.ppu),
          count: digits ? Number(digits) : 0,
          detail: $('.detail', line).value.trim()
        };
      });
    }

    function refresh() {
      const problem = dateProblem();
      $('#date-error').textContent = problem;
      const d = dateEl.value;
      $('#day-used').textContent = d ? `Submissions for ${prettyDate(d)}: ${usedOn(d)} of ${maxDay} used.` : `Up to ${maxDay} submissions per date.`;
      const vals = lineValues();
      let points = 0, anyLine = false, bigOk = true;
      vals.forEach((v) => {
        const words = $('.words', v.el);
        const big = $('.big-confirm', v.el);
        $('.line-pts', v.el).textContent = v.count > 0 ? `${formatIN(v.count * v.ppu)} pts` : '';
        if (v.count > 0) {
          anyLine = true;
          points += v.count * v.ppu;
          words.textContent = wordsIN(v.count);
          if (v.count > LARGE) {
            big.classList.remove('hidden');
            $('.big-text', v.el).textContent =
              `Yes, I did ${wordsIN(v.count)} (${formatIN(v.count)}) ${v.name}. I have not added an extra zero.`;
            if (!$('.big-ok', v.el).checked) bigOk = false;
          } else {
            big.classList.add('hidden');
            $('.big-ok', v.el).checked = false;
          }
        } else {
          words.textContent = '';
          big.classList.add('hidden');
        }
      });
      $('#entry-points').textContent = formatIN(points);
      $('#jap-submit').disabled = !!problem || !anyLine || !bigOk;
      return { problem, vals, points };
    }

    // Counts: digits only, Indian commas as you type, words beneath.
    $all('.count', form).forEach((input) => {
      input.addEventListener('input', () => {
        const digits = digitsOnly(input.value).slice(0, 12);
        input.value = digits ? formatIN(Number(digits)) : '';
        // A changed number must be confirmed again if it is large.
        $('.big-ok', input.closest('.jap-line')).checked = false;
        refresh();
      });
    });
    $all('.big-ok', form).forEach((c) => c.addEventListener('change', refresh));

    dateEl.addEventListener('change', () => {
      const problem = dateProblem();
      API.track('date_pick', 'chosen_date', { value: dateEl.value },
        problem ? 'rejected' : 'ok', problem ? 'inline_date_error' : null, problem || null);
      refresh();
    });
    timeEl.addEventListener('change', refresh);
    refresh();

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const { problem, vals, points } = refresh();
      if (problem) return;
      const filled = vals.filter((v) => v.count > 0);

      // Final confirmation: every line, in numbers and words.
      const ok = await confirmModal({
        title: 'Have you double checked and are ready to submit?',
        bodyHtml: `
          <p class="muted">${esc(task.title_name)} · ${prettyDate(dateEl.value)}, ${esc(timeEl.value)}</p>
          <ul class="confirm-list">
            ${filled.map((v) => `<li><b>${esc(v.name)}</b>: ${formatIN(v.count)}<br>
              <span class="w">${esc(wordsIN(v.count))}</span></li>`).join('')}
          </ul>
          <p>This entry: <b>${formatIN(points)} points</b></p>`,
        confirmText: 'Yes, submit',
        cancelText: 'Go back and check'
      });
      API.track('final_confirm', 'jap_submit', { confirmed: ok });
      if (!ok) return;

      const btn = $('#jap-submit');
      btn.disabled = true;
      const res = await API.call('submit', {
        p_token: getToken(),
        p_timeline_id: task.timeline_id,
        p_chosen_date: dateEl.value,
        p_chosen_time: timeEl.value,
        p_lines: filled.map((v) => ({ entry_type_id: v.entry_type_id, count: v.count, detail: v.detail || null }))
      });
      if (handleSessionLost(res)) return;
      if (!res.ok) {
        $('#form-error').textContent = res.message;
        btn.disabled = false;
        return;
      }
      celebrate(res.data, task, filled);
    });
  }

  // ===================================================================
  // CELEBRATION after a successful submit
  // ===================================================================
  // A tiny celebration (petals and the points), then the offering:
  // a glass card with the prayer, in English or Hindi.
  const PRAYER = {
    en: (n) => `O Shri Radhe Rani, I have chanted ${n} Naam Jap and offer it at Your lotus feet. Please forgive any shortcomings or mistakes, and kindly accept it.`,
    hi: (n) => `हे श्री राधे रानी, अभी मैंने ${n} नाम-जप किया है, वह आपके श्रीचरणों में समर्पित है। इसमें जो भी कमी या भूल हुई हो, कृपया क्षमा करें और इसे स्वीकार करें।`
  };
  const LANG_KEY = 'nikunj_prayer_lang';
  const getLang = () => { try { return localStorage.getItem(LANG_KEY) || 'hi'; } catch (e) { return 'hi'; } };
  const setLang = (l) => { try { localStorage.setItem(LANG_KEY, l); } catch (e) { /* private mode: not remembered */ } };
  const LOTUS = '<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M16 6c3 3.5 3 9 0 13-3-4-3-9.5 0-13z"/><path d="M16 19c-2.5-4.5-7-6.5-11-6 .5 4.5 5 7.5 11 6zM16 19c2.5-4.5 7-6.5 11-6-.5 4.5-5 7.5-11 6z"/><path d="M5 23c3.5 1.5 7.5 2 11 2s7.5-.5 11-2"/></svg>';

  function celebrate(data, task, lines) {
    const wrap = document.createElement('div');
    wrap.className = 'celebrate';
    const pct = progressPct(data.total_points, data.target_points);
    const totalCount = (lines || []).reduce((a, l) => a + l.count, 0);
    let petals = '';
    for (let i = 0; i < 22; i++) {
      petals += `<span class="petal" style="left:${(i * 37) % 100}%;animation-delay:${(i % 8) * 0.18}s;
        background:${['#f3a9c0', '#f7d36b', '#ffffff', '#c9a0e8'][i % 4]}"></span>`;
    }
    wrap.innerHTML = `${petals}
      <div class="box" role="dialog" aria-label="Entry recorded">
        <p class="muted" style="margin:0">Radhe Radhe</p>
        <div class="big">+${formatIN(data.submission_points)}</div>
        <p class="muted" style="margin:0">points recorded · ${esc(task.title_name)}</p>
        <div class="ring-wrap">${UI.ring(pct, 76, 5, 16)}</div>
        <p class="ring-line">${formatIN(data.total_points)} of ${formatIN(data.target_points)} · ${toGo(data.points_left)}</p>
        <div class="prayer hidden" id="prayer">
          <div class="prayer-head">
            ${LOTUS}
            <div class="seg" role="group" aria-label="Language">
              <button type="button" data-lang="en">English</button>
              <button type="button" data-lang="hi">हिंदी</button>
            </div>
          </div>
          <p id="prayer-text"></p>
        </div>
        <div class="btn-row" style="justify-content:center"><button class="btn primary hidden" id="celebrate-done" data-log="celebrate_done">Continue</button></div>
      </div>`;
    document.body.appendChild(wrap);

    const show = (lang) => {
      const p = $('#prayer-text', wrap);
      p.textContent = PRAYER[lang](formatIN(totalCount));
      p.setAttribute('lang', lang);
      $all('[data-lang]', wrap).forEach((b) => b.classList.toggle('on', b.dataset.lang === lang));
    };
    $all('[data-lang]', wrap).forEach((b) => b.addEventListener('click', () => {
      setLang(b.dataset.lang); show(b.dataset.lang);
      API.track('select', 'prayer_language', { lang: b.dataset.lang });
    }));
    show(getLang());
    // After a short moment of celebration, the offering appears.
    setTimeout(() => {
      wrap.classList.add('calm');
      $('#prayer', wrap).classList.remove('hidden');
      $('#celebrate-done', wrap).classList.remove('hidden');
    }, 1400);
    // Continue goes back to the task, with its new totals.
    $('#celebrate-done', wrap).addEventListener('click', () => { wrap.remove(); reopenTask(task.timeline_id); });
  }

  // ===================================================================
  // ENTERING NIKUNJ: a short moment after sign-in, then the person's own
  // background. First-timers choose their place before going home.
  // ===================================================================
  async function loadPreferences() {
    const res = await API.call('get_preferences', { p_token: getToken() });
    if (handleSessionLost(res)) return null;
    if (!res.ok) return { background: null, recent_backgrounds: [], profile_complete: true, active_tasks: 1 };
    state.recent = res.data.recent_backgrounds || [];
    state.prefs = res.data;
    return res.data;
  }

  async function enterNikunj() {
    const veil = document.createElement('div');
    veil.className = 'entering';
    // The picture is shown whole (never cropped); a soft blurred copy of
    // it fills the rest of a tall phone screen.
    veil.innerHTML = `
      <div class="entering-fill"></div>
      <img src="img/entering-nikunj.webp" alt="">
      <span>Being carried to Radha Rani and Laal Ju…</span>`;
    document.body.appendChild(veil);
    const prefs = await loadPreferences();
    if (!prefs) { veil.remove(); return; }
    // While the picture is fully visible, swap the background and draw the
    // next screen underneath, so the fade-out reveals it (not the sign-in form).
    setTimeout(() => {
      if (prefs.background) THEME.apply(prefs.background);
      nextStep(prefs);
    }, 1100);
    setTimeout(() => veil.remove(), 2800);
  }

  // Ordered list for the chooser: most recent picks first, then the rest.
  function orderedBackgrounds() {
    const all = THEME.list();
    const recent = state.recent.map((id) => THEME.get(id)).filter(Boolean);
    return recent.concat(all.filter((b) => !state.recent.includes(b.id)));
  }

  function tileHtml(b) {
    return `<button type="button" class="tile ${b.id === THEME.current() ? 'sel' : ''}" data-bg="${esc(b.id)}" aria-label="${esc(b.name)}">
      <img src="img/thumb/${esc(b.id)}.webp" alt="" loading="lazy"><span>${esc(b.name)}</span></button>`;
  }

  // Save after a short pause, so tapping through several tiles quickly
  // only saves the one the person settles on.
  let saveTimer = null;
  function chooseBackground(id, container) {
    THEME.apply(id);
    $all('.tile', container).forEach((t) => t.classList.toggle('sel', t.dataset.bg === id));
    API.track('select', 'background', { id });
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const res = await API.call('set_background', { p_token: getToken(), p_background_id: id });
      if (handleSessionLost(res)) return;
      if (res.ok) state.recent = res.data.recent_backgrounds;
    }, 600);
  }

  // First time in: the beginning of the profile step (M18).
  async function showChooseFirst() {
    showChrome(true);
    main.innerHTML = '<p class="muted on-photo">Loading…</p>';
    await fetchDefault();
    // The default (set by the head admin) comes first, already chosen:
    // Continue keeps it, or they tap another and then Continue.
    const def = THEME.get(window.APP_CONFIG.DEFAULT_BACKGROUND) ? window.APP_CONFIG.DEFAULT_BACKGROUND : THEME.list()[0].id;
    const tiles = [THEME.get(def)].concat(THEME.list().filter((b) => b.id !== def));
    THEME.apply(def);
    main.innerHTML = `
      ${UI.hero(`${dots(2)}<h1>Choose your place</h1>
        <p class="sub">Pick the picture you'd like behind your naam jap. You can change it any time from the picture button at the top.</p>`)}
      <div class="card">
        <div class="tile-grid" id="first-tiles" style="margin-top:0">${tiles.map(tileHtml).join('')}</div>
        <div class="btn-row"><button class="btn primary block" id="first-done" data-log="first_background_done">Continue</button></div>
      </div>`;
    const grid = $('#first-tiles');
    const first = $(`.tile[data-bg="${def}"]`, grid);
    if (first) first.insertAdjacentHTML('beforeend', '<em class="tile-tag">Default</em>');
    $all('.tile', grid).forEach((t) => {
      t.classList.toggle('sel', t.dataset.bg === def);
      t.addEventListener('click', () => chooseBackground(t.dataset.bg, grid));
    });
    $('#first-done').addEventListener('click', async () => {
      // Save now, whichever tile is chosen (the default included).
      clearTimeout(saveTimer);
      const btn = $('#first-done'); btn.disabled = true;
      const id = THEME.current();
      const res = await API.call('set_background', { p_token: getToken(), p_background_id: id });
      if (handleSessionLost(res)) return;
      if (!res.ok) { btn.disabled = false; toast(res.message, 'error'); return; }
      state.recent = res.data.recent_backgrounds;
      state.prefs.background = id;
      // Still the first-time flow: straight on to choosing a task.
      if (!state.prefs.active_tasks) showJoin(true); else showHome();
    });
  }

  // ===================================================================
  // FIRST STEPS, in order, until each is done:
  //   1. a few profile details   2. choose your place
  //   3. join a task: choose title → timeline → pledge → proof notice
  //
  // Who counts as a first-timer: someone who has not finished steps 1
  // and 2, the steps saved on their account for good. Step 3 is shown
  // right after step 2 (see showChooseFirst), never at a later sign-in:
  // everyone who has done 1 and 2 lands on home, even if all their
  // tasks have ended or been archived (archiving removes the joins, so
  // "has joined a task" can't tell a returning sadhak from a new one).
  // IF THE FIRST-TIME STEPS CHANGE, update this check so it still tests
  // the last step that is kept for good. See PROJECT_CONTEXT.md §9.5.
  // ===================================================================
  function nextStep(prefs) {
    if (!prefs.profile_complete) return showProfileStep();
    if (!prefs.background) return showChooseFirst();
    return showHome();
  }

  function dots(n) {
    return `<div class="steps-dots" aria-label="Step ${n} of 5">${[1, 2, 3, 4, 5].map((i) => `<span class="${i <= n ? 'on' : ''}"></span>`).join('')}</div>`;
  }

  function showProfileStep() {
    showChrome(true);
    const p = state.prefs || {};
    main.innerHTML = `
      ${UI.hero(`${dots(1)}<h1>A little about you</h1><p class="sub">So the admins can recognise you in the WhatsApp group.</p>`)}
      <form class="card" id="profile-form" novalidate>
        <label for="pf-group" style="margin-top:0">WhatsApp group you're from</label>
        <input id="pf-group" type="text" maxlength="100" value="${esc(p.whatsapp_group || '')}" placeholder="e.g. Radha Naam Sadhaks">
        <label for="pf-name">Your WhatsApp profile name</label>
        <input id="pf-name" type="text" maxlength="100" value="${esc(p.whatsapp_name || '')}" placeholder="As it appears in WhatsApp">
        <div class="field-error" id="pf-error"></div>
        <button class="btn primary block" type="submit" data-log="profile_save">Continue</button>
      </form>`;
    $('#profile-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const group = $('#pf-group').value.trim(), name = $('#pf-name').value.trim();
      if (!group || !name) { $('#pf-error').textContent = 'Please fill in both.'; return; }
      const res = await API.call('save_profile', { p_token: getToken(), p_whatsapp_group: group, p_whatsapp_name: name });
      if (handleSessionLost(res)) return;
      if (!res.ok) { $('#pf-error').textContent = res.message; return; }
      Object.assign(state.prefs, { whatsapp_group: group, whatsapp_name: name, profile_complete: true });
      nextStep(state.prefs);
    });
  }

  // Join a task: titles (grouped), each with its timelines as pills.
  async function showJoin(first) {
    showChrome(true, first ? null : showHome);
    main.innerHTML = '<p class="muted on-photo">Loading…</p>';
    const res = await API.call('list_joinable', { p_token: getToken() });
    if (handleSessionLost(res)) return;
    if (!res.ok) { main.innerHTML = `<div class="card">${esc(res.message)}</div>`; return; }
    const tls = res.data.timelines;

    // Group timelines under their title.
    const titles = [];
    tls.forEach((t) => {
      let g = titles.find((x) => x.title_id === t.title_id);
      if (!g) { g = { title_id: t.title_id, title_name: t.title_name, category_name: t.category_name, timelines: [] }; titles.push(g); }
      g.timelines.push(t);
    });

    main.innerHTML = `
      ${UI.hero(`${first ? dots(3) : ''}<h1>Choose a task</h1><p class="sub">Pick the naam jap, then its time period.</p>`)}
      <div class="d-body">
      ${titles.length ? titles.map((g) => `
        <div class="card join-card" data-title="${esc(g.title_id)}">
          <div class="eyebrow">${esc(g.category_name)}</div>
          <h3>${esc(g.title_name)}</h3>
          <div class="tl-pills">
            ${g.timelines.map((t) => `<button type="button" class="tl-pill" data-tl="${esc(t.timeline_id)}" ${t.joined ? 'disabled' : ''}>
              ${prettyDate(t.start_date).replace(/ \d{4}$/, '')} – ${prettyDate(t.end_date)}${t.joined ? ' · joined' : ''}</button>`).join('')}
          </div>
          <div class="join-detail hidden"></div>
        </div>`).join('') : '<div class="card"><p class="muted" style="margin:0">No tasks are open to join right now. Please check back soon.</p></div>'}
      </div>`;

    $all('.tl-pill').forEach((pill) => pill.addEventListener('click', () => {
      const t = tls.find((x) => x.timeline_id === pill.dataset.tl);
      const card = pill.closest('.join-card');
      $all('.tl-pill').forEach((p) => p.classList.toggle('sel', p === pill));
      $all('.join-detail').forEach((d) => d.classList.add('hidden'));
      const box = $('.join-detail', card);
      box.classList.remove('hidden');
      box.innerHTML = `
        <div class="stats">
          <div class="stat"><b>${formatIN(t.target_points)}</b><small>target points</small></div>
          <div class="stat"><b>${t.max_submissions_per_day}</b><small>entries a day</small></div>
          <div class="stat"><b>${prettyDate(t.end_date).replace(/ \d{4}$/, '')}</b><small>ends</small></div>
        </div>
        <ul>${t.entry_types.map((e) => `<li><span>${esc(e.entry_type_name)}</span><span class="muted">${formatIN(e.points_per_unit)} ${Number(e.points_per_unit) === 1 ? 'pt' : 'pts'} each</span></li>`).join('')}</ul>
        <button class="btn primary block" style="margin-top:12px" data-log="join_selected">Join this task</button>`;
      API.track('select', 'join_timeline', { timeline_id: t.timeline_id });
      $('button.btn', box).addEventListener('click', () => showPledge(t, first));
    }));
  }

  function showPledge(t, first) {
    showChrome(true, () => showJoin(first));
    main.innerHTML = `
      ${UI.hero(`${first ? dots(4) : ''}<h1>Your pledge</h1>
        <p class="sub">${esc(t.title_name)} · ${prettyDate(t.start_date)} – ${prettyDate(t.end_date)}</p>`)}
      <div class="card">
        <p class="pledge-text">I pledge to enter my naam jap truthfully, only what I have actually done, and to follow the rules of this task.</p>
        <p class="pledge-text" lang="hi">मेरा संकल्प है कि मैं अपना नाम-जप सच्चाई से दर्ज करूँ, केवल उतना जितना वास्तव में किया हो, और इस कार्य के नियमों का पालन करूँ।</p>
        <label class="check-row"><input type="checkbox" id="pledge-ok"> I take this pledge</label>
        <div class="btn-row"><button class="btn primary block" id="pledge-next" disabled data-log="pledge_accept">Continue</button></div>
      </div>`;
    $('#pledge-ok').addEventListener('change', (e) => { $('#pledge-next').disabled = !e.target.checked; });
    $('#pledge-next').addEventListener('click', () => showProofNotice(t, first));
  }

  function showProofNotice(t, first) {
    showChrome(true, () => showPledge(t, first));
    main.innerHTML = `
      ${UI.hero(`${first ? dots(5) : ''}<h1>Keep real pictures</h1>
        <p class="sub">${esc(t.title_name)} · ${prettyDate(t.start_date)} – ${prettyDate(t.end_date)}</p>`)}
      <div class="card">
        <p class="pledge-text">For every entry, please keep real pictures of your jap, for example your counter or mala count. Admins may ask you on WhatsApp to share proof of an entry.</p>
        <p class="pledge-text" lang="hi">कृपया हर प्रविष्टि के लिए अपने जप की असली तस्वीरें, जैसे काउंटर या माला की गिनती, सँभालकर रखें। एडमिन व्हाट्सऐप पर किसी प्रविष्टि का प्रमाण माँग सकते हैं।</p>
        <label class="check-row"><input type="checkbox" id="proof-ok"> I understand</label>
        <div class="field-error" id="join-error"></div>
        <div class="btn-row" style="margin-top:10px"><button class="btn primary block" id="proof-next" disabled data-log="join_confirm">Join and begin</button></div>
      </div>`;
    $('#proof-ok').addEventListener('change', (e) => { $('#proof-next').disabled = !e.target.checked; });
    $('#proof-next').addEventListener('click', async () => {
      $('#proof-next').disabled = true;
      const res = await API.call('enroll', { p_token: getToken(), p_timeline_id: t.timeline_id, p_pledge: true, p_proof_notice: true });
      if (handleSessionLost(res)) return;
      if (!res.ok) { $('#join-error').textContent = res.message; $('#proof-next').disabled = false; return; }
      if (state.prefs) state.prefs.active_tasks = (state.prefs.active_tasks || 0) + 1;
      toast(res.message, 'good');
      showHome();
    });
  }

  // The drawer from the top.
  function openDrawer() {
    const tiles = $('#drawer-tiles');
    tiles.innerHTML = orderedBackgrounds().map(tileHtml).join('');
    $all('.tile', tiles).forEach((t) => t.addEventListener('click', () => chooseBackground(t.dataset.bg, tiles)));
    $('#drawer').classList.add('open');
    $('#drawer').setAttribute('aria-hidden', 'false');
    API.track('click', 'open_background_drawer');
  }
  function closeDrawer() {
    $('#drawer').classList.remove('open');
    $('#drawer').setAttribute('aria-hidden', 'true');
  }
  $('#bg-btn').addEventListener('click', () => ($('#drawer').classList.contains('open') ? closeDrawer() : openDrawer()));
  $('#drawer-done').addEventListener('click', closeDrawer);

  // Just the picture: hide everything; any tap brings the page back.
  $('#view-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    closeDrawer();
    API.track('click', 'view_picture');
    UI.viewPicture(THEME.file());
  });

  // ===================================================================
  // SIGN OUT and start-up
  // ===================================================================
  $('#logout-btn').addEventListener('click', async () => {
    API.flush(true);
    await API.call('sign_out', { p_token: getToken() });
    setToken(null);
    location.reload();               // fresh page: the gate, newest version
  });

  // Returning with a live session (for example after switching apps):
  // straight to their own background and home, no doors.
  async function resume() {
    THEME.apply(window.APP_CONFIG.DEFAULT_BACKGROUND);
    const prefs = await loadPreferences();
    if (!prefs) return;
    if (prefs.background) THEME.apply(prefs.background);
    nextStep(prefs);
  }

  // The default background is set by the head admin. It is asked for fresh
  // each time it is needed (opening, the gate, the first choose-your-place
  // step), so a tab left open follows a change made since. Until it
  // arrives, or if it can't be fetched, the one in config.js is used.
  function fetchDefault() {
    return API.call('get_default_background', {}).then((res) => {
      const id = res.ok && res.data && res.data.background;
      if (id && THEME.get(id)) window.APP_CONFIG.DEFAULT_BACKGROUND = id;
    }).catch(() => {});
  }
  $('#app-version').textContent = 'v' + window.APP_VERSION;   // footer, signed in only
  if (getToken()) fetchDefault().then(resume);
  else showGate();
  UI.showPendingNotice();
})();
