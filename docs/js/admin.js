// =====================================================================
// admin.js — the admin page.
// Tabs: Users · Tasks · Progress · Entries · Log
// The admin password is kept in memory only until sign-in succeeds.
// =====================================================================
(function () {
  const { esc, $, $all, toast, confirmModal, pinBoxes, prettyDate, istParts } = UI;
  const { formatIN, wordsIN, digitsOnly } = NUM;

  // A moment shown as Indian time: "02 Dec 2026, 23:51:17 IST", or without
  // the year for the log table. The log arrives already in IST with no
  // zone written on it ("2026-12-02T23:51:17"); such a time is read as IST,
  // not as the browser's own zone. A time with a zone (…Z, …+05:30) is
  // converted.
  const IST_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short',
    year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  function istStamp(ts, short) {
    let t = String(ts || '');
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) t = t.replace(' ', 'T') + '+05:30';
    const d = new Date(t);
    if (isNaN(d)) return String(ts || '');
    const p = Object.fromEntries(IST_FMT.formatToParts(d).map((x) => [x.type, x.value]));
    const hh = p.hour === '24' ? '00' : p.hour;
    return short ? `${p.day} ${p.month} ${hh}:${p.minute}:${p.second}`
                 : `${p.day} ${p.month} ${p.year}, ${hh}:${p.minute}:${p.second} IST`;
  }
  const TOKEN_KEY = 'nikunj_admin_token';

  const state = { adminPassword: null, me: null, tab: 'users', config: null, users: [] };
  const main = $('#main');

  const getToken = () => sessionStorage.getItem(TOKEN_KEY);
  const setToken = (t) => (t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY));
  API.setTokenGetter(getToken);

  // Log every tap on an element that carries data-log="name": the words on
  // it, the tab it was on and, for a person's button, who it was for.
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-log]');
    if (!el || !getToken()) return;
    const words = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const who = el.dataset.id && (state.users || []).find((u) => u.user_id === el.dataset.id);
    API.track('click', el.getAttribute('data-log'), {
      label: words || null,
      screen: state.tab ? `Admin · ${state.tab}` : 'Admin',
      about: who ? `${who.user_name} (${who.email})` : null
    });
  }, true);   // capture: note the screen before the tap changes it

  // Every admin call goes through here, so a lost session is handled once.
  async function adminCall(fn, params) {
    const res = await API.call(fn, Object.assign({ p_token: getToken() }, params || {}));
    if (res.code === 'not_admin') {
      setToken(null);
      UI.reloadWithNotice('Please sign in as an admin again.', 'error');
    }
    return res;
  }

  // ===================================================================
  // SIGN IN / SIGN UP
  // ===================================================================
  // The top bar: "Nikunj Marg" or a back button on the left, the tools
  // (signed in only) on the right.
  let backFn = null;
  function chrome(signedIn, back) {
    ['#admin-logout', '#bg-btn', '#view-btn', '#app-version'].forEach((id) => $(id).classList.toggle('hidden', !signedIn));
    backFn = back || null;
    $('#back-btn').classList.toggle('hidden', !backFn);
    $('#brand').classList.toggle('hidden', !!backFn);
    window.scrollTo(0, 0);
  }
  $('#back-btn').addEventListener('click', () => { if (backFn) backFn(); });

  function showSignIn() {
    chrome(false);
    if ($('#drawer').classList.contains('open')) $('#drawer').classList.remove('open');
    main.innerHTML = `
      ${UI.hero('<div class="eyebrow">Admin</div><h1>Sign in</h1><p class="sub">For admins of Nikunj Marg only.</p>')}
      <form class="card" id="as-form" novalidate>
        <label for="as-pw" style="margin-top:0">Admin password</label>
        <input id="as-pw" type="password" autocomplete="off" value="${esc(state.adminPassword || '')}">
        <label for="as-email">Email</label>
        <input id="as-email" type="email" autocomplete="email" autocapitalize="none">
        <label>PIN</label>
        <div id="as-pin"></div>
        <div class="field-error" id="as-error"></div>
        <button class="btn primary block" type="submit">Sign in</button>
        <button class="link-btn" type="button" id="go-admin-signup">New admin? Request access</button>
      </form>`;
    const err = $('#as-error');
    const pin = pinBoxes($('#as-pin'), (m) => { err.textContent = m; });
    $('#go-admin-signup').addEventListener('click', showSignUp);
    $('#as-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      state.adminPassword = $('#as-pw').value;
      const res = await API.call('admin_sign_in', {
        p_admin_password: state.adminPassword,
        p_email: $('#as-email').value.trim().toLowerCase(),
        p_pin: pin.value()
      });
      if (!res.ok) {
        err.textContent = res.message;
        if (['account_locked', 'account_unavailable', 'no_admin_access'].includes(res.code)) {
          // More tries can't help: greyed out until the email changes.
          const btn = $('#as-form button[type=submit]');
          pin.setDisabled(true); btn.disabled = true;
          $('#as-email').addEventListener('input', () => { pin.setDisabled(false); btn.disabled = false; err.textContent = ''; }, { once: true });
        } else pin.clear();
        return;
      }
      setToken(res.data.token);
      state.adminPassword = null;
      state.me = res.data;
      API.track('app_version', window.APP_VERSION, { portal: 'admin' });
      sessionStorage.setItem('nikunj_admin_me', JSON.stringify(res.data));
      showShell();
    });
  }

  function showSignUp() {
    chrome(false, showSignIn);
    main.innerHTML = `
      ${UI.hero('<div class="eyebrow">Admin</div><h1>Request access</h1><p class="sub">You will see nothing until the head admin approves you.</p>')}
      <form class="card" id="asu-form" novalidate>
        <label for="asu-pw" style="margin-top:0">Admin password</label>
        <input id="asu-pw" type="password" autocomplete="off">
        <label for="asu-email">Email</label>
        <input id="asu-email" type="email" autocapitalize="none">
        <label for="asu-email2">Type your email again</label>
        <input id="asu-email2" type="email" autocapitalize="none">
        <label for="asu-name">Your name</label>
        <input id="asu-name" type="text" maxlength="100">
        <div class="field-error" id="asu-error"></div>
        <button class="btn primary block" type="submit">Request access</button>
      </form>`;
    $('#asu-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#asu-error');
      const email = $('#asu-email').value.trim().toLowerCase();
      if (email !== $('#asu-email2').value.trim().toLowerCase()) { err.textContent = 'The two emails do not match.'; return; }
      const res = await API.call('admin_sign_up', {
        p_admin_password: $('#asu-pw').value, p_email: email, p_user_name: $('#asu-name').value.trim()
      });
      if (!res.ok) {
        err.textContent = res.message;
        if (res.code === 'no_admin_access') {
          // Greyed out until the email is changed.
          const btn = $('#asu-form button[type=submit]');
          btn.disabled = true;
          const reopen = () => { btn.disabled = false; err.textContent = ''; };
          $('#asu-email').addEventListener('input', reopen, { once: true });
          $('#asu-email2').addEventListener('input', reopen, { once: true });
        }
        return;
      }
      chrome(false);
      main.innerHTML = `
        ${UI.hero('<div class="eyebrow">Admin</div><h1>Your PIN</h1><p class="sub">It is shown only this once.</p>')}
        <div class="card">
          <div class="banner warn" style="margin-top:0"><b>Save this PIN now.</b> It will not be shown again.</div>
          <div class="pin-reveal">${esc(res.data.pin)}</div>
          <p class="muted">${esc(res.message)}</p>
          <button class="btn primary block" id="asu-done">Back to sign in</button>
        </div>`;
      $('#asu-done').addEventListener('click', showSignIn);
    });
  }

  // ===================================================================
  // SHELL with tabs
  // ===================================================================
  const TABS = [
    ['users', 'Users'], ['tasks', 'Tasks'], ['progress', 'Progress'], ['entries', 'Entries'], ['log', 'Log']
  ];

  async function showShell() {
    chrome(true);
    loadTheme();
    state.me = state.me || JSON.parse(sessionStorage.getItem('nikunj_admin_me') || 'null');
    const head = state.me && state.me.role === 'head_admin';
    main.innerHTML = `
      ${UI.hero(`<h1>Admin</h1>
        <p class="sub">Signed in as <b>${esc(state.me ? state.me.user_name : '')}</b>${head ? ' · Head admin' : ''}</p>`, 44)}
      <nav class="tabs admin-tabs" role="tablist">
        ${TABS.map(([k, label]) => `<button role="tab" data-tab="${k}" data-log="tab_${k}" class="${k === state.tab ? 'active' : ''}">${label}</button>`).join('')}
      </nav>
      <section id="tab-body"></section>`;
    $all('[data-tab]').forEach((b) => b.addEventListener('click', () => {
      state.tab = b.dataset.tab;
      $all('[data-tab]').forEach((x) => x.classList.toggle('active', x === b));
      renderTab();
    }));
    await loadConfig();
    renderTab();
  }

  async function loadConfig() {
    const res = await adminCall('admin_get_config');
    if (res.ok) state.config = res.data;
  }

  async function loadUsers() {
    const res = await adminCall('admin_list_users', { p_status: null });
    if (res.ok) state.users = res.data.users;
    return res.ok;
  }

  function timelineLabel(tl) {
    const title = state.config.titles.find((t) => t.title_id === tl.title_id);
    return `${title ? title.title_name : '?'} · ${prettyDate(tl.start_date)} – ${prettyDate(tl.end_date)}`;
  }

  // With nothing chosen, pick the timeline running today (IST), if any.
  function timelineOptions(selected) {
    if (!selected) {
      const today = istParts().date;
      const now = state.config.timelines.find((tl) => tl.start_date <= today && tl.end_date >= today);
      if (now) selected = now.timeline_id;
    }
    const today = istParts().date;
    return state.config.timelines.map((tl) =>
      `<option value="${esc(tl.timeline_id)}" ${tl.timeline_id === selected ? 'selected' : ''}>${esc(timelineLabel(tl))}${tl.end_date < today ? ' · ended' : ''}</option>`).join('');
  }

  function renderTab() {
    const body = $('#tab-body');
    body.innerHTML = '<p class="muted on-photo">Loading…</p>';
    ({ users: renderUsers, tasks: renderTasks, progress: renderProgress, entries: renderEntries, log: renderLog })[state.tab](body);
  }

  // ===================================================================
  // USERS
  // ===================================================================
  // Filters on top (status, task); then one line per person — name, admin
  // tag, status, email. Tap a line to open the rest.
  async function renderUsers(body) {
    await loadConfig();
    if (!(await loadUsers())) return;
    state.openUsers = state.openUsers || new Set();
    const tls = state.config.timelines.slice().sort((a, b) => b.start_date.localeCompare(a.start_date));
    body.innerHTML = `
      <div class="card"><div class="two-col">
        <div><label for="u-filter" style="margin-top:0">Status</label>
        <select id="u-filter">
          <option value="">Everyone</option>
          <option value="pending">Pending</option><option value="approved">Approved</option>
          <option value="admins">Admins</option>
          <option value="rejected">Rejected</option><option value="blocked">Blocked</option>
          <option value="empty">Empty (may sign up again)</option>
        </select></div>
        <div><label for="u-task" style="margin-top:0">Task</label>
        <select id="u-task"><option value="">All tasks</option>
          ${tls.map((tl) => `<option value="${esc(tl.timeline_id)}">${esc(timelineLabel(tl))}</option>`).join('')}
        </select></div>
      </div></div>
      <div id="u-list" style="margin-top:12px"></div>`;
    const draw = () => {
      const f = $('#u-filter').value, task = $('#u-task').value;
      const list = state.users.filter((u) =>
        (!f || (f === 'admins' ? u.role !== 'user' : u.status === f)) &&
        (!task || (u.tasks || []).some((t) => t.timeline_id === task && t.enrolled)));
      $('#u-list').innerHTML = list.length
        ? `<div class="card list-card"><div class="list-count">${list.length} ${list.length === 1 ? 'person' : 'people'}</div>${list.map(userCard).join('')}</div>`
        : '<div class="card"><p class="muted" style="margin:0">Nobody here.</p></div>';
      $all('.u-head', $('#u-list')).forEach((h) => h.addEventListener('click', () => {
        const row = h.closest('.u-row');
        row.classList.toggle('open');
        h.setAttribute('aria-expanded', row.classList.contains('open'));
        if (row.classList.contains('open')) state.openUsers.add(row.dataset.id); else state.openUsers.delete(row.dataset.id);
      }));
      $all('[data-act]', $('#u-list')).forEach((b) => b.addEventListener('click', () => userAction(b.dataset.act, b.dataset.id)));
    };
    $('#u-filter').addEventListener('change', draw);
    $('#u-task').addEventListener('change', draw);
    draw();
  }

  function userCard(u) {
    const btn = (act, label, cls, off) => `<button class="btn small ${cls || 'ghost'}" data-act="${act}" data-id="${esc(u.user_id)}" data-log="user_${act}" ${off ? 'disabled' : ''}>${label}</button>`;
    const acts = [];
    const head = u.role === 'head_admin';
    const iAmHead = state.me && state.me.role === 'head_admin';
    if (!head) {
      if (u.status === 'pending') acts.push(btn('approve', 'Approve', 'primary', u.role === 'user' && !u.profile_complete), btn('reject', 'Reject'), btn('reset_pin', 'Reset PIN'));
      if (u.status === 'approved') acts.push(btn('reset_pin', 'Reset PIN'), btn('delete', 'Delete'), btn('block', 'Block', 'danger'));
      if (u.status === 'rejected' && u.entries_delete_after) acts.push(btn('cancel_deletion', 'Cancel deletion', 'primary'), btn('block', 'Block', 'danger'));
      if (u.status === 'blocked') acts.push(btn('readmit', 'Re-admit'));
      if (iAmHead && u.status === 'approved' && u.role === 'user') acts.push(btn('make_admin', 'Make admin'));
      if (iAmHead && u.role === 'admin') acts.push(btn('remove_admin', 'Remove admin'));
    }
    const p = u.profile || {};
    const now = (u.tasks || []).filter((t) => t.current && t.enrolled);
    const lockTag = u.locked
      ? (head ? '<span class="badge rejected">locked</span>'
              : `<button type="button" class="badge rejected tag-btn" data-act="unlock" data-id="${esc(u.user_id)}" data-log="user_unlock_tag">locked</button>`)
      : '';
    const open = state.openUsers && state.openUsers.has(u.user_id);
    return `
      <div class="u-row ${open ? 'open' : ''}" data-id="${esc(u.user_id)}">
        <div class="u-line">
          <button type="button" class="u-head" aria-expanded="${open}">
            <span class="u-who">
              <span class="u-name">${esc(u.user_name || '(no name)')}${u.admin_label ? ` <span class="u-tag">${esc(u.admin_label)}</span>` : ''}</span>
              <span class="u-meta">${esc(u.email)}</span>
            </span>
            <span class="badge ${esc(u.status)}">${esc(u.status)}</span>
            <span class="chev">›</span>
          </button>
          ${lockTag}
        </div>
        <div class="u-more">
          <div class="u-meta">WhatsApp: ${p.whatsapp_name || p.whatsapp_group
            ? `${esc(p.whatsapp_name || '–')} · ${esc(p.whatsapp_group || '–')}` : '<i>not given yet</i>'}</div>
          <div class="u-tasks">${now.length
            ? now.map((t) => `<span class="mini-chip">${esc(t.title_name)} · ${prettyDate(t.start_date).replace(/ \d{4}$/, '')} – ${prettyDate(t.end_date)}</span>`).join('')
            : '<span class="u-meta">Not in any task now</span>'}</div>
          ${u.status === 'pending' && u.role === 'user' && !u.profile_complete ? '<div class="u-meta" style="margin-top:8px">Can be approved after they give their WhatsApp group and name (asked on their first sign-in).</div>' : ''}
          ${u.entries_delete_after ? `<div class="banner warn">Entries and PIN will be deleted on ${esc(new Date(u.entries_delete_after).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</div>` : ''}
          ${acts.length ? `<div class="actions">${acts.join('')}</div>` : ''}
        </div>
      </div>`;
  }

  async function userAction(act, userId) {
    const u = state.users.find((x) => x.user_id === userId);
    const name = esc(u.user_name);
    let res;

    if (act === 'unlock' || act === 'reset_pin') {
      const body = act === 'unlock'
        ? `<p><b>${name}</b> is locked after 3 wrong PINs.</p><p>To unlock, make a new PIN and send it to them yourself. Their old PIN stops working.</p>`
        : `<p>A new PIN will be made for <b>${name}</b>. Their old PIN stops working and they are signed out.</p>`;
      if (!(await confirmModal({ title: act === 'unlock' ? 'Unlock with a new PIN?' : 'Reset PIN?', bodyHtml: body, confirmText: 'Reset PIN' }))) return;
      res = await adminCall('admin_reset_pin', { p_user_id: userId });
      if (res.ok) {
        await confirmModal({
          title: 'New PIN — shown once',
          bodyHtml: `<div class="pin-reveal">${esc(res.data.pin)}</div><p>Send this to <b>${name}</b> yourself (email or WhatsApp). It will not be shown again.</p>`,
          confirmText: 'I have sent it', cancelText: 'Close'
        });
      }
    } else if (act === 'make_admin' || act === 'remove_admin') {
      const make = act === 'make_admin';
      const ok = await confirmModal({
        title: make ? 'Make admin?' : 'Remove admin?',
        bodyHtml: make
          ? `<p><b>${name}</b> becomes an admin and gets the next admin number. They sign in on the admin page with the admin password and their own PIN.</p>`
          : `<p><b>${name}</b> goes back to being a sadhak. Their admin page stops working at once; their entries stay.</p>`,
        confirmText: make ? 'Make admin' : 'Remove admin', danger: !make
      });
      if (!ok) return;
      res = await adminCall('admin_set_role', { p_user_id: userId, p_make_admin: make });
    } else if (act === 'cancel_deletion') {
      const choice = await chooseCancelStatus(name);
      if (!choice) return;
      res = await adminCall('admin_set_status', { p_user_id: userId, p_action: 'cancel_deletion', p_new_status: choice });
    } else {
      const words = {
        approve: ['Approve?', `<p>Approve <b>${name}</b>?</p>`, false],
        reject: ['Reject?', `<p>Reject <b>${name}</b>? They are signed out at once. Their entries and PIN will be deleted automatically in 15 days unless you cancel the deletion.</p>`, true],
        delete: ['Delete?', `<p>Delete <b>${name}</b>? They are signed out at once and can't sign in. Their entries and PIN are deleted automatically in 15 days. Until then you can cancel the deletion.</p>`, true],
        block: ['Block?', `<p>Block <b>${name}</b>? They cannot sign in or sign up again until re-admitted.</p>`, true],
        readmit: ['Re-admit?', `<p>Re-admit <b>${name}</b>? Their status becomes empty, and they can sign up again with the same email to get a new PIN.</p>`, false]
      }[act];
      if (!(await confirmModal({ title: words[0], bodyHtml: words[1], confirmText: words[0].replace('?', ''), danger: words[2] }))) return;
      // Delete is the server's 'reject' for someone already approved.
      res = await adminCall('admin_set_status', { p_user_id: userId, p_action: act === 'delete' ? 'reject' : act });
    }

    if (res && res.ok) toast(res.message || 'Done.', 'good');
    else if (res) toast(res.message, 'error');
    renderTab();
  }

  function chooseCancelStatus(name) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `
        <div class="modal" role="dialog" aria-modal="true">
          <h2>Cancel deletion for ${name}</h2>
          <p>Choose their status:</p>
          <label class="check-row"><input type="radio" name="cs" value="approved"> Approved: their PIN keeps working</label>
          <label class="check-row"><input type="radio" name="cs" value="empty"> Empty: PIN deleted, entries kept; they sign up again for a new PIN</label>
          <div class="modal-actions">
            <button class="btn ghost" data-x="no">Go back</button>
            <button class="btn primary" data-x="yes">Cancel deletion</button>
          </div>
        </div>`;
      document.body.appendChild(wrap);
      wrap.querySelector('[data-x="no"]').onclick = () => { wrap.remove(); resolve(null); };
      wrap.querySelector('[data-x="yes"]').onclick = () => {
        const picked = wrap.querySelector('input[name="cs"]:checked');
        if (!picked) { toast('Choose a status first.', 'error'); return; }
        wrap.remove(); resolve(picked.value);
      };
    });
  }

  // ===================================================================
  // TASKS: a tree you walk down, one level under the other
  //   Categories (row) → Titles (row) → Timelines (row) → timeline settings
  //   * Tap a box to open the level below it; tap another box to switch.
  //   * "+" boxes turn into a text box in place; a new box opens at once.
  //   * Double-tap a name to rename it. The bin icon deletes (with a check).
  //   * Saving redraws only the tree, with no "Loading…" flash.
  // ===================================================================
  const sel = { cat: null, title: null, tl: null };   // what is open right now
  const rowScroll = {};                                // sideways scroll per row

  const BIN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>';

  // Reload from the server and redraw the tree in place.
  async function refreshTasks() {
    await loadConfig();
    const body = $('#tab-body');
    if (body && state.tab === 'tasks') renderTasks(body, false);
  }

  async function renderTasks(body, reload = true) {
    $all('.hrow[data-row]', body).forEach((r) => { rowScroll[r.dataset.row] = r.scrollLeft; });
    if (reload || !state.config) await loadConfig();
    const c = state.config;

    // Keep the selection only if it still exists.
    if (!c.categories.some((x) => x.category_id === sel.cat)) { sel.cat = null; sel.title = null; sel.tl = null; }
    const titles = c.titles.filter((t) => t.category_id === sel.cat);
    if (!titles.some((t) => t.title_id === sel.title)) { sel.title = null; sel.tl = null; }
    const timelines = c.timelines.filter((t) => t.title_id === sel.title)
      .sort((a, b) => (a.start_date < b.start_date ? 1 : -1));
    if (sel.tl !== 'new' && !timelines.some((t) => t.timeline_id === sel.tl)) sel.tl = null;

    const cat = c.categories.find((x) => x.category_id === sel.cat);
    const title = c.titles.find((x) => x.title_id === sel.title);
    const tl = c.timelines.find((x) => x.timeline_id === sel.tl);

    const crumb = [cat && cat.category_name, title && title.title_name,
                   sel.tl === 'new' ? 'New timeline' : tl && `${prettyDate(tl.start_date)} – ${prettyDate(tl.end_date)}`]
      .filter(Boolean).map(esc).join(' <span class="muted">›</span> ');

    const chip = (level, id, isSel, inner, delKind, delLabel, tall) => `
      <div class="chip ${tall ? 'tall' : ''} ${isSel ? 'sel' : ''}" role="button" tabindex="0" data-pick="${level}" data-id="${esc(id)}">
        ${inner}
        <button type="button" class="chip-del" data-del="${delKind}" data-id="${esc(id)}" aria-label="Delete ${esc(delLabel)}">${BIN}</button>
      </div>`;

    body.innerHTML = `
      <p class="muted on-photo">Tap a box to open it · double-tap a name to rename · bin to delete.</p>
      <div class="crumb">${crumb || '<span class="muted">Start by adding a category</span>'}</div>

      <div class="card">
        <h3>Categories</h3>
        <div class="hrow" data-row="cats">
          ${c.categories.map((x) => chip('cat', x.category_id, x.category_id === sel.cat,
            `<span class="nm" data-edit="category" data-id="${esc(x.category_id)}">${esc(x.category_name)}</span>`,
            'category', x.category_name)).join('')}
          <button type="button" class="chip add" data-add="category">+ Category</button>
        </div>
      </div>

      ${cat ? `
      <div class="card">
        <h3>Titles in ${esc(cat.category_name)}</h3>
        <div class="hrow" data-row="titles">
          ${titles.map((x) => chip('title', x.title_id, x.title_id === sel.title,
            `<span class="nm" data-edit="title" data-id="${esc(x.title_id)}">${esc(x.title_name)}</span>
             <small>${c.timelines.filter((t) => t.title_id === x.title_id).length} timeline(s)</small>`,
            'title', x.title_name, true)).join('')}
          <button type="button" class="chip add tall" data-add="title">+ Title</button>
        </div>
      </div>` : ''}

      ${title ? `
      <div class="card">
        <h3>Timelines of ${esc(title.title_name)}</h3>
        <div class="hrow" data-row="tls">
          ${timelines.map((x) => chip('tl', x.timeline_id, x.timeline_id === sel.tl,
            `<span class="nm">${prettyDate(x.start_date)} – ${prettyDate(x.end_date)}</span>
             <small>Target ${formatIN(x.target_points)}</small>`,
            'timeline', 'this timeline', true)).join('')}
          <button type="button" class="chip add tall ${sel.tl === 'new' ? 'sel' : ''}" data-pick="tl" data-id="new">+ Timeline</button>
        </div>
      </div>` : ''}

      <div id="tl-form"></div>

      <details class="card" ${state.typesOpen ? 'open' : ''} id="all-types">
        <summary><b>All jap types</b> <span class="muted">(shared by every task · double-tap to rename)</span></summary>
        <div class="hrow" style="margin-top:12px">
          ${c.entry_types.map((e) => chip('none', e.entry_type_id, false,
            `<span class="nm" data-edit="entry_type" data-id="${esc(e.entry_type_id)}">${esc(e.entry_type_name)}</span>`,
            'entry_type', e.entry_type_name)).join('') || '<span class="muted">None yet. Add them inside a timeline.</span>'}
        </div>
      </details>`;

    $all('.hrow[data-row]', body).forEach((r) => { r.scrollLeft = rowScroll[r.dataset.row] || 0; });
    $('#all-types').addEventListener('toggle', (e) => { state.typesOpen = e.target.open; });

    // Tap (or Enter key) to open a level. Redraws from what's loaded: instant.
    $all('[data-pick]', body).forEach((b) => {
      const open = () => {
        const id = b.dataset.id, level = b.dataset.pick;
        if (level === 'none') return;
        if ((level === 'cat' && sel.cat === id) || (level === 'title' && sel.title === id) ||
            (level === 'tl' && sel.tl === id)) return;                    // already open
        if (level === 'cat') { sel.cat = id; sel.title = null; sel.tl = null; }
        if (level === 'title') { sel.title = id; sel.tl = null; }
        if (level === 'tl') sel.tl = id;
        // Hold the page height a moment so boxes don't jump under the finger.
        main.style.minHeight = document.documentElement.scrollHeight + 'px';
        renderTasks(body, false);
        setTimeout(() => { main.style.minHeight = ''; }, 700);
      };
      b.addEventListener('click', open);
      b.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === b) open(); });
    });

    $all('[data-add]', body).forEach((b) => b.addEventListener('click', () => addInPlace(b)));
    $all('[data-edit]', body).forEach((span) => onDoubleTap(span, () => editInPlace(span)));
    $all('[data-del]', body).forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      deletePiece(b.dataset.del, b.dataset.id);
    }));

    if (title && (tl || sel.tl === 'new')) timelineForm(tl ? tl.timeline_id : null);
  }

  // ---------------------------------------------------------------
  // Delete, with a check first. The server refuses anything that
  // still has something under it, and says what to remove first.
  // ---------------------------------------------------------------
  async function deletePiece(kind, id) {
    const c = state.config;
    const names = {
      category: () => c.categories.find((x) => x.category_id === id).category_name,
      title: () => c.titles.find((x) => x.title_id === id).title_name,
      timeline: () => { const t = c.timelines.find((x) => x.timeline_id === id); return `${prettyDate(t.start_date)} – ${prettyDate(t.end_date)}`; },
      entry_type: () => c.entry_types.find((x) => x.entry_type_id === id).entry_type_name
    };
    const label = { category: 'category', title: 'title', timeline: 'timeline', entry_type: 'jap type' }[kind];
    const ok = await confirmModal({
      title: `Delete this ${label}?`,
      bodyHtml: `<p><b>${esc(names[kind]())}</b></p><p class="muted">It can only be deleted if nothing depends on it.</p>`,
      confirmText: 'Delete', danger: true
    });
    if (!ok) return;
    const fn = { category: 'admin_delete_category', title: 'admin_delete_title',
                 timeline: 'admin_delete_timeline', entry_type: 'admin_delete_entry_type' }[kind];
    const param = { category: 'p_category_id', title: 'p_title_id', timeline: 'p_timeline_id', entry_type: 'p_entry_type_id' }[kind];
    const res = await adminCall(fn, { [param]: id });
    toast(res.message, res.ok ? 'good' : 'error');
    if (res.ok) {
      if (kind === 'category' && sel.cat === id) { sel.cat = null; sel.title = null; sel.tl = null; }
      if (kind === 'title' && sel.title === id) { sel.title = null; sel.tl = null; }
      if (kind === 'timeline' && sel.tl === id) sel.tl = null;
      refreshTasks();
    }
  }

  // Phones don't fire a reliable "double-click", so we time two taps,
  // matched by what was tapped (kind + id), since the first tap may
  // redraw the screen.
  const lastTap = { key: null, at: 0 };
  function onDoubleTap(el, handler) {
    el.addEventListener('click', (e) => {
      const key = el.dataset.edit + ':' + el.dataset.id;
      const now = Date.now();
      if (lastTap.key === key && now - lastTap.at < 450) {
        e.preventDefault(); e.stopPropagation();
        lastTap.key = null;
        handler();
      } else {
        lastTap.key = key; lastTap.at = now;
      }
    });
  }

  const SAVERS = {
    category: (id, name) => adminCall('admin_save_category', { p_category_id: id, p_category_name: name }),
    title: (id, name) => {
      const t = state.config.titles.find((x) => x.title_id === id);
      return adminCall('admin_save_title', { p_title_id: id, p_category_id: t ? t.category_id : sel.cat, p_title_name: name });
    },
    entry_type: (id, name) => adminCall('admin_save_entry_type', { p_entry_type_id: id, p_entry_type_name: name })
  };

  // Replace a name with a text box; Enter or tapping away saves, Esc cancels.
  function editInPlace(span) {
    const kind = span.dataset.edit, id = span.dataset.id, old = span.textContent.trim();
    const input = document.createElement('input');
    input.type = 'text'; input.value = old; input.className = 'inline-edit'; input.maxLength = 150;
    span.replaceWith(input);
    input.focus(); input.select();
    ['click', 'pointerup', 'keydown'].forEach((ev) => input.addEventListener(ev, (e) => e.stopPropagation()));
    let done = false;
    const finish = async (save) => {
      if (done) return; done = true;
      const name = input.value.trim();
      if (save && name && name !== old) {
        const res = await SAVERS[kind](id, name);
        toast(res.ok ? 'Renamed.' : res.message, res.ok ? 'good' : 'error');
      }
      refreshTasks();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  // A "+" box becomes a text box; saving creates the item and opens it.
  function addInPlace(btn) {
    const kind = btn.dataset.add;
    const input = document.createElement('input');
    input.type = 'text'; input.className = 'inline-edit chip-input'; input.maxLength = 150;
    input.placeholder = { category: 'New category', title: 'New title' }[kind];
    btn.replaceWith(input);
    input.focus();
    let done = false;
    const finish = async (save) => {
      if (done) return; done = true;
      const name = input.value.trim();
      if (save && name) {
        const res = await SAVERS[kind](null, name);
        if (!res.ok) toast(res.message, 'error');
        else {
          if (kind === 'category') { sel.cat = res.data.category_id; sel.title = null; sel.tl = null; }
          if (kind === 'title') { sel.title = res.data.title_id; sel.tl = null; }
        }
      }
      refreshTasks();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  // ---------------------------------------------------------------
  // The timeline's settings, and its jap types as a small table:
  //   [ jap type name ] [ points ] [bin]
  //   + Add jap type
  // Nothing is sent to the server until "Save timeline", so adding rows
  // never reloads the page or clears what was typed.
  // ---------------------------------------------------------------
  function timelineForm(timelineId) {
    const c = state.config;
    const tl = c.timelines.find((t) => t.timeline_id === timelineId) || {
      start_date: '', end_date: '', target_points: '', max_submissions_per_day: 2,
      backdate_entry_allowed: false, lock_date: null, recalc_on_change: false
    };
    const pts = c.timeline_points.filter((p) => p.timeline_id === timelineId);
    const typeName = (id) => (c.entry_types.find((e) => e.entry_type_id === id) || {}).entry_type_name || '';
    const box = $('#tl-form');
    box.innerHTML = `
      <div class="card">
        <div class="row-head">
          <h3 style="margin:0">${timelineId ? 'Timeline settings' : 'New timeline'}</h3>
          ${timelineId ? `<button type="button" class="chip-del" id="tl-delete" aria-label="Delete this timeline">${BIN}</button>` : ''}
        </div>
        <div class="two-col">
          <div><label>Start</label><input id="tl-start" type="date" value="${esc(tl.start_date)}"></div>
          <div><label>End</label><input id="tl-end" type="date" value="${esc(tl.end_date)}"></div>
        </div>
        <div class="two-col">
          <div><label>Target points (per person)</label><input id="tl-target" type="text" inputmode="numeric" autocomplete="off" value="${esc(tl.target_points == null ? '' : formatIN(tl.target_points))}"></div>
          <div><label>Max submissions per date</label><input id="tl-max" type="text" inputmode="numeric" autocomplete="off" value="${esc(tl.max_submissions_per_day)}"></div>
        </div>
        <label class="check-row"><input type="checkbox" id="tl-back" ${tl.backdate_entry_allowed ? 'checked' : ''}> Back-dating allowed</label>
        <div id="tl-lock-wrap" class="${tl.backdate_entry_allowed ? '' : 'hidden'}">
          <label>Lock date (optional)</label>
          <p class="muted" style="margin:2px 0 0;font-size:0.8rem">Until this date has passed, sadhaks can back-date to the start date. After it, every date up to and including it is locked; only later dates can be picked. Empty = back to the start date, always.</p>
          <input id="tl-lock" type="date" value="${esc(tl.lock_date || '')}">
        </div>
        <label class="check-row"><input type="checkbox" id="tl-recalc" ${tl.recalc_on_change ? 'checked' : ''}> Recalculate past points when points change</label>

        <h3 style="margin-top:18px">Jap types and points</h3>
        <div class="jt-table">
          <div class="jt-head">Each jap type and the points one count is worth</div>
          <div id="jt-rows"></div>
        </div>
        <datalist id="jt-names">${c.entry_types.map((e) => `<option value="${esc(e.entry_type_name)}">`).join('')}</datalist>
        <button type="button" class="chip add" id="jt-add" style="margin-top:10px">+ Add jap type</button>

        <div class="field-error" id="tl-error"></div>
        <button class="btn primary block" id="tl-save">Save timeline</button>
      </div>`;

    const rows = $('#jt-rows', box);
    function addRow(name, points) {
      const row = document.createElement('div');
      row.className = 'jt-row';
      row.innerHTML = `
        <input type="text" class="jt-name" list="jt-names" maxlength="100" placeholder="e.g. Radha Naam" value="${esc(name || '')}" aria-label="Jap type">
        <input type="text" class="jt-points" inputmode="decimal" autocomplete="off" value="${esc(points == null || points === '' ? '' : String(Number(points)))}" placeholder="Points each, e.g. 1" aria-label="Points each">
        <button type="button" class="chip-del" aria-label="Remove this jap type from the timeline">${BIN}</button>`;
      $('.chip-del', row).addEventListener('click', () => row.remove());
      rows.appendChild(row);
      return row;
    }
    pts.forEach((p) => addRow(typeName(p.entry_type_id), p.points_per_unit));
    if (!pts.length) addRow('', '');
    $('#jt-add', box).addEventListener('click', () => $('.jt-name', addRow('', '')).focus());

    $('#tl-back', box).addEventListener('change', (e) => $('#tl-lock-wrap').classList.toggle('hidden', !e.target.checked));
    if (timelineId) $('#tl-delete', box).addEventListener('click', () => deletePiece('timeline', timelineId));

    $('#tl-save', box).onclick = async () => {
      const err = $('#tl-error', box);
      err.textContent = '';

      // 1. Read and check the jap-type rows (blank rows are ignored).
      // Points are typed as text (a number box can be nudged by the scroll
      // wheel or arrow keys, turning 3 into 2.99): a number above 0 with at
      // most 2 decimals.
      const lines = $all('.jt-row', rows).map((r) => {
        const raw = $('.jt-points', r).value.replace(/[\s,]/g, '');
        return { name: $('.jt-name', r).value.trim(), raw, points: /^\d+(\.\d{1,2})?$/.test(raw) ? Number(raw) : NaN };
      }).filter((l) => l.name || l.raw);
      if (!lines.length) { err.textContent = 'Add at least one jap type with its points.'; return; }
      const seen = new Set();
      for (const l of lines) {
        if (!l.name) { err.textContent = 'Every row needs a jap type name.'; return; }
        if (!(l.points > 0)) { err.textContent = `Points for "${l.name}" must be a number above 0, with at most 2 decimals (like 1, 3 or 2.5).`; return; }
        const key = l.name.toLowerCase();
        if (seen.has(key)) { err.textContent = `"${l.name}" is listed twice.`; return; }
        seen.add(key);
      }

      const target = digitsOnly($('#tl-target').value), maxDay = digitsOnly($('#tl-max').value);
      if (!target || Number(target) < 1) { err.textContent = 'Target points must be a whole number above 0.'; return; }
      if (!maxDay || Number(maxDay) < 1 || Number(maxDay) > 20) { err.textContent = 'Max submissions per date must be a whole number from 1 to 20.'; return; }

      const btn = $('#tl-save', box);
      btn.disabled = true;
      try {
        // 2. Save the timeline itself (the database checks dates and overlaps).
        const res = await adminCall('admin_save_timeline', {
          p_timeline_id: timelineId,
          p_title_id: sel.title,
          p_start_date: $('#tl-start').value || null,
          p_end_date: $('#tl-end').value || null,
          p_target_points: Number(target),
          p_max_submissions_per_day: Number(maxDay),
          p_backdate_entry_allowed: $('#tl-back').checked,
          p_lock_date: $('#tl-back').checked ? ($('#tl-lock').value || null) : null,
          p_recalc_on_change: $('#tl-recalc').checked
        });
        if (!res.ok) { err.textContent = res.message; return; }

        // 3. Find each jap type by name, creating any that don't exist yet.
        const points = [];
        for (const l of lines) {
          let type = state.config.entry_types.find((e) => e.entry_type_name.toLowerCase() === l.name.toLowerCase());
          let id = type && type.entry_type_id;
          if (!id) {
            const made = await adminCall('admin_save_entry_type', { p_entry_type_id: null, p_entry_type_name: l.name });
            if (!made.ok) { err.textContent = `"${l.name}": ${made.message}`; return; }
            id = made.data.entry_type_id;
            state.config.entry_types.push({ entry_type_id: id, entry_type_name: l.name });
          }
          points.push({ entry_type_id: id, points_per_unit: l.points });
        }

        // 4. Save the points list for this timeline.
        const res2 = await adminCall('admin_set_timeline_points', { p_timeline_id: res.data.timeline_id, p_points: points });
        if (!res2.ok) { err.textContent = res2.message; return; }

        sel.tl = res.data.timeline_id;
        toast('Timeline saved.', 'good');
        refreshTasks();
      } finally {
        btn.disabled = false;
      }
    };
  }

  // ===================================================================
  // PROGRESS: everyone's totals for one timeline
  // ===================================================================
  async function renderProgress(body) {
    await loadConfig();
    if (!state.config.timelines.length) { body.innerHTML = '<p class="muted on-photo">No timelines yet.</p>'; return; }
    body.innerHTML = `
      <div class="card"><div id="p-storage"></div>
      <label for="p-tl" style="margin-top:0">Timeline</label>
      <select id="p-tl">${timelineOptions()}</select>
      <div class="btn-row" style="margin-top:14px"><button class="btn ghost small" id="p-csv" disabled>Download .csv</button></div></div>
      <div id="p-table" style="margin-top:12px"></div>
      <div id="p-archive"></div>`;
    showStorage();
    let rows = [], target = 0;
    // Percent done: not capped, so 112% shows someone past the target.
    const pct = (p) => (p.percent_done !== undefined && p.percent_done !== null ? Number(p.percent_done)
      : target > 0 ? Math.round(Number(p.total_points) * 1000 / target) / 10 : 0);
    const left = (p) => Math.max(target - Number(p.total_points), 0);
    const load = async () => {
      $('#p-csv').disabled = true;
      const res = await adminCall('admin_overview', { p_timeline_id: $('#p-tl').value });
      if (!res.ok) return;
      target = Number(res.data.target_points);
      rows = res.data.participants;
      $('#p-csv').disabled = !rows.length;
      $('#p-table').innerHTML = rows.length ? `
        <div class="table-wrap"><table class="progress-table">
          <tr><th>Sadhak</th><th class="num">Total</th><th class="num">Done</th><th>Target reached</th><th class="num">Today</th><th class="num">Left</th></tr>
          ${rows.map((p) => `<tr>
            <td><b>${esc(p.user_name)}</b><div class="muted">${esc(p.email)}</div>
                <span class="badge ${esc(p.status)}">${esc(p.status)}</span></td>
            <td class="num">${formatIN(p.total_points)}</td>
            <td class="num ${pct(p) >= 100 ? 'pct-done' : ''}">${pct(p)}%</td>
            <td class="nowrap">${p.target_reached_on ? prettyDate(p.target_reached_on) : '<span class="muted">—</span>'}</td>
            <td class="num">${formatIN(p.today_points)}</td>
            <td class="num">${formatIN(left(p))}</td></tr>`).join('')}
        </table></div>
        <p class="muted on-photo" style="margin-top:10px">Target: ${formatIN(target)} points per person. Target reached is the date of the entry that took the total to the target.</p>` : '<p class="muted on-photo">No entries yet.</p>';
    };
    $('#p-tl').addEventListener('change', () => { load(); archiveCard(); });
    // The table as a spreadsheet file, named after the task and its dates.
    $('#p-csv').addEventListener('click', () => {
      const tl = state.config.timelines.find((t) => t.timeline_id === $('#p-tl').value);
      const head = ['Sadhak', 'Email', 'Status', 'Total points', 'Target points', 'Percent done', 'Target reached on', 'Today points', 'Points left', 'Entries'];
      const lines = rows.map((p) => [p.user_name, p.email, p.status, Number(p.total_points), target, pct(p),
        p.target_reached_on || '', Number(p.today_points), left(p), p.submissions]);
      const name = tl ? `progress_${timelineLabel(tl)}`.replace(/[^\w\u0900-\u097F-]+/g, '_').replace(/_+/g, '_') : 'progress';
      downloadCsv(`${name}.csv`, head, lines);
    });
    load();
    archiveCard();
  }

  // ---------------------------------------------------------------
  // Database size, against the free plan's 500 MB.
  // ---------------------------------------------------------------
  async function showStorage() {
    const box = $('#p-storage');
    if (!box) return;
    const res = await adminCall('admin_storage', {});
    if (!res.ok || !$('#p-storage')) return;
    const used = Number(res.data.database_bytes), limit = Number(res.data.limit_bytes);
    const pct = Math.min(100, Math.round(used * 100 / limit));
    const level = pct >= 80 ? 'bad' : pct >= 60 ? 'warn' : '';
    box.innerHTML = `
      <div class="storage ${level}">
        <div class="storage-top"><span>Database</span><span><b>${formatIN(Math.round(used / 1048576))} MB</b> of ${formatIN(Math.round(limit / 1048576))} MB</span></div>
        <div class="storage-bar"><span style="width:${pct}%"></span></div>
        ${level ? '<p class="storage-note">Getting full. Archive tasks that have ended (pick one below) to make room.</p>' : ''}
      </div>`;
  }

  // ---------------------------------------------------------------
  // Archive an ended task: download everything about it as one file,
  // then remove it from the database. Head admin only. Each server call
  // does a small piece, so this repeats calls and shows progress.
  // ---------------------------------------------------------------
  function archiveCard() {
    const box = $('#p-archive');
    const tl = state.config.timelines.find((t) => t.timeline_id === $('#p-tl').value);
    if (!box || !tl) return;
    const today = istParts().date;
    if (tl.end_date >= today) { box.innerHTML = ''; return; }
    if (!(state.me && state.me.role === 'head_admin')) {
      box.innerHTML = '<p class="muted on-photo" style="margin-top:12px">This task has ended. The head admin can archive it to make room in the database.</p>';
      return;
    }
    box.innerHTML = `
      <div class="card archive-card">
        <h3>Archive this task</h3>
        <p class="muted">It ended on ${prettyDate(tl.end_date)}. Download everything about it in one file: the task, every sadhak's progress, every entry, and the activity log for its dates. Then remove it from the database to make room.</p>
        <button class="btn primary block" id="ar-prepare">Prepare the archive</button>
        <p class="ar-status" id="ar-status" aria-live="polite"></p>
        <div class="btn-row hidden" id="ar-files">
          <button class="btn ghost" id="ar-md">Download .md</button>
          <button class="btn ghost" id="ar-html">Download as web page</button>
        </div>
        <div class="hidden" id="ar-remove-wrap">
          <label class="check-row"><input type="checkbox" id="ar-saved"> I have saved the file and opened it</label>
          <button class="btn danger block" id="ar-remove" disabled>Remove this task from the database</button>
        </div>
        <div class="field-error" id="ar-error"></div>
      </div>`;

    let run = null, file = null, counts = null;
    const status = (t) => { $('#ar-status').textContent = t; };
    const fail = (msg, removing) => {
      $('#ar-error').textContent = removing
        ? `Stopped part way: ${msg} Press Remove again to finish; the file you saved is complete.`
        : `Stopped: ${msg} Nothing was removed. Press Prepare to try again.`;
      status('');
    };
    const save = (text, name, type) => {
      const url = URL.createObjectURL(new Blob([text], { type }));
      const a = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      $('#ar-remove-wrap').classList.remove('hidden');
      API.track('click', 'archive_download', { file: name });
    };

    $('#ar-prepare').addEventListener('click', async () => {
      const btn = $('#ar-prepare');
      btn.disabled = true;
      $('#ar-error').textContent = '';
      $('#ar-files').classList.add('hidden');
      $('#ar-remove-wrap').classList.add('hidden');
      try {
        let r = await adminCall('admin_archive_start', { p_timeline_id: tl.timeline_id });
        if (!r.ok) throw new Error(r.message);
        run = r.data.run_id;
        // 1. Collect the log, 2,000 events at a time.
        do {
          r = await adminCall('admin_archive_step', { p_run_id: run });
          if (!r.ok) throw new Error(r.message);
          status(`Collecting the log… ${formatIN(r.data.events)} events`);
        } while (!r.data.done);
        counts = r.data.counts;
        // 2. Read everything, page by page.
        const s = await adminCall('admin_archive_get', { p_run_id: run, p_part: 'summary' });
        if (!s.ok) throw new Error(s.message);
        const pages = async (part, total, label) => {
          const rows = [];
          for (;;) {
            const p = await adminCall('admin_archive_get', { p_run_id: run, p_part: part, p_offset: rows.length });
            if (!p.ok) throw new Error(p.message);
            rows.push(...p.data.rows);
            status(`Reading ${label}… ${formatIN(rows.length)} of ${formatIN(total)}`);
            if (!p.data.more) return rows;
          }
        };
        const entries = await pages('entries', counts.submissions, 'entries');
        const events = await pages('events', counts.events, 'the log');
        // 3. Build the file.
        status('Making the file…');
        await new Promise((res) => setTimeout(res, 30));     // let the line above show first
        file = window.ARCHIVE.build({ summary: s.data, entries, events });
        status(`Ready: ${formatIN(s.data.people.length)} sadhaks · ${formatIN(entries.length)} entries · ${formatIN(events.length)} log events.`);
        $('#ar-files').classList.remove('hidden');
        btn.textContent = 'Prepare again';
      } catch (e) {
        fail(e.message || 'Something went wrong.');
      }
      btn.disabled = false;
    });

    $('#ar-md').addEventListener('click', () => save(file.md, file.name + '.md', 'text/markdown;charset=utf-8'));
    $('#ar-html').addEventListener('click', () => save(file.html, file.name + '.html', 'text/html;charset=utf-8'));
    $('#ar-saved').addEventListener('change', (e) => { $('#ar-remove').disabled = !e.target.checked; });

    $('#ar-remove').addEventListener('click', async () => {
      const gone = Number(counts.events) - Number(counts.events_kept);
      const sure = await confirmModal({
        title: 'Remove this task?',
        bodyHtml: `<p><b>${esc(timelineLabel(tl))}</b></p>
          <p>This removes its ${formatIN(counts.submissions)} entries, the sadhaks' joins, and ${formatIN(gone)} log events, for good.
          The sadhaks themselves stay${Number(counts.events_kept) ? `, and ${formatIN(counts.events_kept)} log events that another running task still needs stay too` : ''}.</p>
          <p class="muted">Only the file you saved will have them.</p>`,
        confirmText: 'Remove for good',
        danger: true
      });
      if (!sure) return;
      const btn = $('#ar-remove');
      btn.disabled = true; $('#ar-prepare').disabled = true;
      $('#ar-error').textContent = '';
      try {
        let r, n = 0;
        do {
          r = await adminCall('admin_archive_delete', { p_run_id: run });
          if (!r.ok) throw new Error(r.message);
          n += 1;
          status(`${r.message} (${n})`);
        } while (!r.data.done);
        toast('Archived and removed.', 'good');
        state.config = null;
        await renderProgress($('#tab-body'));
        const note = $('#p-storage');
        if (note) note.insertAdjacentHTML('afterend', '<p class="storage-note">The freed space is reused for new entries and logs, so the size above may not drop straight away.</p>');
      } catch (e) {
        fail(e.message || 'Something went wrong.', true);
        btn.disabled = false; $('#ar-prepare').disabled = false;
      }
    });
  }

  // A .csv file that Excel and Google Sheets open correctly: a BOM so
  // Hindi names show, quotes around every cell, and a leading ' on any
  // text starting with = + - @ so it can't run as a formula.
  function downloadCsv(name, head, lines) {
    const cell = (v) => {
      let t = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
      if (typeof v === 'string' && /^[=+\-@\t\r]/.test(t)) t = "'" + t;
      return `"${t.replace(/"/g, '""')}"`;
    };
    const text = '\ufeff' + [head, ...lines].map((r) => r.map(cell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    API.track('click', 'download_csv', { file: name });
  }

  // ===================================================================
  // ENTRIES: view and delete (Delete now, S6)
  // ===================================================================
  // Pick people → the timeline list shows only their tasks → pick one →
  // their entries appear. Each entry: name | date and time (IST) | points;
  // open it to see each jap: type | count | points.
  async function renderEntries(body) {
    await loadConfig();
    if (!(await loadUsers())) return;
    body.innerHTML = `
      <div class="card">
        <label style="margin-top:0">People (pick one or more)</label>
        <div id="e-users" class="pick-list">
          ${state.users.map((u) => `<label class="check-row">
            <input type="checkbox" value="${esc(u.user_id)}"> ${esc(u.user_name || '(no name)')} <span class="muted">${esc(u.email)}</span></label>`).join('')}
        </div>
        <label for="e-tl">Their tasks</label>
        <select id="e-tl" disabled><option value="">Pick a person first</option></select>
      </div>
      <div id="e-list"></div>`;
    $all('#e-users input').forEach((c) => c.addEventListener('change', fillEntryTimelines));
    $('#e-tl').addEventListener('change', loadEntries);
  }

  // The timelines the chosen people joined or have entries in; tasks still
  // running come first.
  function fillEntryTimelines() {
    const ids = $all('#e-users input:checked').map((x) => x.value);
    const sel = $('#e-tl');
    const before = sel.value;
    const seen = new Map();
    state.users.filter((u) => ids.includes(u.user_id)).forEach((u) => (u.tasks || []).forEach((t) => seen.set(t.timeline_id, t)));
    const tasks = [...seen.values()].sort((a, b) => (b.current - a.current) || b.start_date.localeCompare(a.start_date));
    if (!ids.length) {
      sel.innerHTML = '<option value="">Pick a person first</option>'; sel.disabled = true; $('#e-list').innerHTML = ''; return;
    }
    if (!tasks.length) {
      sel.innerHTML = '<option value="">Not in any task</option>'; sel.disabled = true; $('#e-list').innerHTML = ''; return;
    }
    sel.disabled = false;
    sel.innerHTML = tasks.map((t) => `<option value="${esc(t.timeline_id)}">${esc(t.title_name)} · ${prettyDate(t.start_date)} – ${prettyDate(t.end_date)}${t.current ? '' : ' (ended)'}</option>`).join('');
    sel.value = seen.has(before) ? before : tasks[0].timeline_id;
    loadEntries();
  }

  async function loadEntries() {
    const ids = $all('#e-users input:checked').map((x) => x.value);
    const tl = $('#e-tl').value;
    const list = $('#e-list');
    if (!ids.length || !tl) { list.innerHTML = ''; return; }
    const res = await adminCall('admin_list_entries', { p_user_ids: ids, p_timeline_id: tl });
    if (!res.ok) return;
    const subs = res.data.submissions;
    if (!subs.length) { list.innerHTML = '<div class="card"><p class="muted" style="margin:0">No entries in this task.</p></div>'; return; }

    const when = (s) => `${prettyDate(s.chosen_date)}<br>${esc(String(s.chosen_time).slice(0, 5))} IST`;
    list.innerHTML = `<div class="card list-card">
      <div class="list-count">${subs.length} entr${subs.length === 1 ? 'y' : 'ies'} · open one to see each jap</div>
      ${subs.map((s) => {
        const pts = s.lines.reduce((a, l) => a + Number(l.points_at_submit), 0);
        return `
        <div class="e-sub" data-sub="${esc(s.submission_id)}">
          <div class="e-head">
            <input type="checkbox" class="sub-check" aria-label="Select this whole entry">
            <button type="button" class="e-toggle" aria-expanded="false">
              <span class="e-name">${esc(s.user_name)}</span>
              <span class="e-when">${when(s)}</span>
              <span class="e-pts">${formatIN(pts)}<small>pts</small></span>
              <span class="chev">›</span>
            </button>
          </div>
          <div class="e-lines">
            <div class="e-line e-cols"><span></span><span>Jap type</span><span>Count</span><span>Points</span></div>
            ${s.lines.map((l) => `<label class="e-line">
              <input type="checkbox" class="line-check" value="${esc(l.submission_line_id)}"
                     data-desc="${esc(s.user_name)} · ${esc(prettyDate(s.chosen_date))} ${esc(String(s.chosen_time).slice(0, 5))} IST · ${esc(l.entry_type_name)} · ${esc(formatIN(l.count))}">
              <span class="e-type">${esc(l.entry_type_name)}${l.detail ? `<small>${esc(l.detail)}</small>` : ''}</span>
              <span class="e-num">${formatIN(l.count)}</span>
              <span class="e-num">${formatIN(l.points_at_submit)}</span>
            </label>`).join('')}
          </div>
        </div>`;
      }).join('')}
      </div>
      <button class="btn danger block" id="e-delete" disabled>Delete selected</button>`;

    // The row opens and closes; the checkbox selects. Separate tap
    // targets, so opening an entry never selects it by accident.
    $all('.e-toggle', list).forEach((b) => b.addEventListener('click', () => {
      const item = b.closest('.e-sub');
      item.classList.toggle('open');
      b.setAttribute('aria-expanded', item.classList.contains('open'));
    }));
    const updateButton = () => {
      const n = $all('.line-check:checked', list).length;
      $('#e-delete').disabled = n === 0;
      $('#e-delete').textContent = n ? `Delete ${n} selected` : 'Delete selected';
    };
    $all('.sub-check', list).forEach((c) => c.addEventListener('change', () => {
      $all('.line-check', c.closest('.e-sub')).forEach((l) => { l.checked = c.checked; });
      updateButton();
    }));
    $all('.line-check', list).forEach((l) => l.addEventListener('change', () => {
      const item = l.closest('.e-sub');
      const all = $all('.line-check', item);
      const on = all.filter((x) => x.checked).length;
      const head = $('.sub-check', item);
      head.checked = on === all.length;
      head.indeterminate = on > 0 && on < all.length;
      updateButton();
    }));

    $('#e-delete').onclick = async () => {
      const picked = $all('.line-check:checked', list);
      const ok = await confirmModal({
        title: `Delete ${picked.length} entr${picked.length === 1 ? 'y' : 'ies'}?`,
        bodyHtml: `<ul class="confirm-list">${picked.map((p) => `<li>${esc(p.dataset.desc)}</li>`).join('')}</ul>
                   <p><b>This can't be undone.</b> It is recorded in the log under your name.</p>`,
        confirmText: 'Delete', danger: true
      });
      if (!ok) return;
      const res2 = await adminCall('admin_delete_entries', { p_line_ids: picked.map((p) => p.value) });
      toast(res2.message, res2.ok ? 'good' : 'error');
      await loadUsers();
      loadEntries();
    };
  }

  // ===================================================================
  // LOG: the trace, with download as CSV or Markdown
  // ===================================================================
  async function renderLog(body) {
    if (!(await loadUsers())) return;
    body.innerHTML = `
      <div class="card">
        <label for="l-user">User</label>
        <select id="l-user"><option value="">Everyone</option>
          ${state.users.map((u) => `<option value="${esc(u.user_id)}">${esc(u.user_name)} (${esc(u.email)})</option>`).join('')}</select>
        <div class="two-col">
          <div><label>From</label><input id="l-from" type="date"></div>
          <div><label>To</label><input id="l-to" type="date"></div>
        </div>
        <button class="btn primary block" id="l-load" style="margin-top:12px">Show events</button>
        <div class="btn-row">
          <button class="btn ghost small" id="l-csv" disabled>Download .csv</button>
          <button class="btn ghost small" id="l-md" disabled>Download .md</button>
        </div>
      </div>
      <div id="l-table"></div>`;
    let rows = [];
    // Columns: the first five show by default; pick more under "Columns".
    // The choice is remembered on this device.
    const COLS = [
      ['when', 'When (IST)', true], ['who', 'Who', true], ['event', 'Event', true], ['affected', 'Affected', true],
      ['outcome', 'Outcome', true], ['source', 'Source'], ['email', 'Email'], ['error', 'Error'],
      ['session', 'Session'], ['seq', 'Seq'], ['target', 'Target'], ['details', 'Details']];
    const COL_KEY = 'nikunj_log_cols';
    let shown;
    try { shown = JSON.parse(localStorage.getItem(COL_KEY) || 'null'); } catch (e) { shown = null; }
    if (!Array.isArray(shown)) shown = COLS.filter((c) => c[2]).map((c) => c[0]);
    const isId = (t) => /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(t || ''));
    const eventWords = (r) => {
      const p = r.payload || {};
      if (r.event_type === 'click') return `click ${r.target || ''}`.trim();
      const val = p.action || p.id || p.lang || (r.target && !isId(r.target) ? r.target : '');
      if (r.event_type === 'select') return `select ${r.target || ''}${val && val !== r.target ? ' · ' + val : ''}`;
      return r.event_type + (val ? ' · ' + val : '');
    };
    const cellOf = {
      when: (r) => `<span class="nw">${esc(istStamp(r.occurred_at, true))}</span>`,
      who: (r) => `${esc(r.user_name || '—')}${r.actor_label ? ` <span class="u-tag">${esc(r.actor_label)}</span>` : ''}`,
      event: (r) => esc(eventWords(r)),
      affected: (r) => { const a = r.affected || (r.payload && r.payload.about); return a ? esc(a).split('; ').join('<br>') : '—'; },
      outcome: (r) => `<span class="badge ${r.outcome === 'ok' ? 'approved' : 'rejected'}">${esc(r.outcome)}</span>`,
      source: (r) => esc(r.source), email: (r) => esc(r.email || '—'),
      error: (r) => esc(r.error_message || r.error_code || '—'),
      session: (r) => `<span class="mono">${esc(String(r.session_id || '—').slice(0, 8))}</span>`,
      seq: (r) => esc(r.seq == null ? '—' : String(r.seq)),
      target: (r) => `<span class="mono">${esc(r.target || '—')}</span>`,
      details: (r) => (r.payload ? `<span class="mono">${esc(JSON.stringify(r.payload)).slice(0, 400)}</span>` : '—')
    };
    function drawLog() {
      const cols = COLS.filter((c) => shown.includes(c[0]));
      $('#l-table').innerHTML = rows.length ? `
        <div class="log-bar"><span class="muted">${rows.length} event${rows.length === 1 ? '' : 's'}</span>
          <button class="btn ghost small" id="l-cols" type="button" aria-expanded="false">Columns</button></div>
        <div class="card col-pick hidden" id="l-pick">${COLS.map((c) => `<label class="check-row">
          <input type="checkbox" value="${c[0]}" ${shown.includes(c[0]) ? 'checked' : ''}> ${c[1]}</label>`).join('')}</div>
        <div class="table-wrap"><table class="log-table">
          <tr>${cols.map((c) => `<th>${c[1]}</th>`).join('')}</tr>
          ${rows.map((r) => `<tr>${cols.map((c) => `<td class="c-${c[0]}">${cellOf[c[0]](r)}</td>`).join('')}</tr>`).join('')}
        </table></div>` : '<div class="card"><p class="muted" style="margin:0">No events.</p></div>';
      if (!rows.length) return;
      $('#l-cols').onclick = () => {
        const pick = $('#l-pick'); pick.classList.toggle('hidden');
        $('#l-cols').setAttribute('aria-expanded', !pick.classList.contains('hidden'));
      };
      $all('#l-pick input').forEach((c) => c.addEventListener('change', () => {
        shown = $all('#l-pick input:checked').map((x) => x.value);
        if (!shown.length) shown = ['event'];
        try { localStorage.setItem(COL_KEY, JSON.stringify(shown)); } catch (e) { /* not kept */ }
        drawLog();
        $('#l-pick').classList.remove('hidden');
      }));
    }
    // IST dates → exact moments (IST is UTC+05:30)
    const istStart = (d) => (d ? `${d}T00:00:00+05:30` : null);
    const istEnd = (d) => (d ? new Date(new Date(`${d}T00:00:00+05:30`).getTime() + 86400000).toISOString() : null);

    $('#l-load').onclick = async () => {
      const res = await adminCall('admin_event_log', {
        p_user_id: $('#l-user').value || null, p_session_id: null,
        p_from: istStart($('#l-from').value), p_to: istEnd($('#l-to').value), p_limit: 2000
      });
      if (!res.ok) return;
      rows = res.data.events;
      $('#l-csv').disabled = $('#l-md').disabled = !rows.length;
      drawLog();
    };

    // Exports: the time written out in IST first.
    const cols = ['time_ist', 'session_id', 'seq', 'user_name', 'actor_label', 'email', 'source', 'event_type', 'target', 'affected', 'outcome', 'error_code', 'error_message', 'payload'];
    const cell = (v) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
    function download(name, text, type) {
      const url = URL.createObjectURL(new Blob([text], { type }));
      const a = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    $('#l-csv').onclick = () => {
      const val = (r, k) => (k === 'time_ist' ? istStamp(r.occurred_at) : r[k]);
      downloadCsv('event_log.csv', cols, rows.map((r) => cols.map((k) => val(r, k))));
    };
    $('#l-md').onclick = () => {
      const m = (v) => cell(v).replace(/\|/g, '\\|').replace(/\n/g, ' ');
      download('event_log.md', [`| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`,
        ...rows.map((r) => `| ${cols.map((k) => m(k === 'time_ist' ? istStamp(r.occurred_at) : r[k])).join(' | ')} |`)].join('\n'), 'text/markdown');
    };
  }

  // ===================================================================
  // SIGN OUT and start-up
  // ===================================================================
  $('#admin-logout').addEventListener('click', async () => {
    API.flush(true);
    await API.call('sign_out', { p_token: getToken() });
    setToken(null);
    sessionStorage.removeItem('nikunj_admin_me');
    location.reload();               // fresh page: sign-in, newest version
  });

  // ===================================================================
  // BACKGROUND: each admin picks their own; the head admin sets the
  // default for every admin who hasn't. Before sign-in, the last one used
  // on this device is shown.
  // ===================================================================
  const BG_KEY = 'nikunj_admin_bg';
  const theme = { mine: null, def: null, canSetDefault: false };
  const fallback = () => theme.def || window.APP_CONFIG.DEFAULT_BACKGROUND;
  const remember = (id) => { try { localStorage.setItem(BG_KEY, id); } catch (e) { /* not kept */ } };
  function applyBg(id) { THEME.apply(THEME.get(id) ? id : window.APP_CONFIG.DEFAULT_BACKGROUND); remember(THEME.current()); }

  async function loadTheme() {
    const res = await API.call('admin_get_theme', { p_token: getToken() });
    if (!res.ok) return;
    theme.mine = res.data.my_theme; theme.def = res.data.default_theme; theme.canSetDefault = res.data.can_set_default;
    applyBg(theme.mine || fallback());
  }

  function drawDrawer() {
    const tiles = $('#drawer-tiles');
    const cur = THEME.current();
    tiles.innerHTML = THEME.list().map((b) => `<button type="button" class="tile ${b.id === cur ? 'sel' : ''}" data-bg="${esc(b.id)}" aria-label="${esc(b.name)}">
      <img src="img/thumb/${esc(b.id)}.webp" alt="" loading="lazy"><span>${esc(b.name)}</span></button>`).join('');
    $all('.tile', tiles).forEach((t) => t.addEventListener('click', () => pickBg(t.dataset.bg)));
    const defName = (THEME.get(fallback()) || {}).name || fallback();
    const isDefault = THEME.current() === fallback();
    $('#drawer-default').textContent = isDefault
      ? `This is the default for everyone: ${defName}.`
      : `Default for everyone: ${defName}. You picked your own.`;
    $('#drawer-actions').innerHTML = `
      ${theme.mine && !isDefault ? '<button class="btn ghost small" id="bg-follow" type="button">Use the default</button>' : ''}
      ${theme.canSetDefault && !isDefault ? '<button class="btn ghost small" id="bg-make-default" type="button">Make this the default for everyone</button>' : ''}`;
    if ($('#bg-follow')) $('#bg-follow').onclick = async () => {
      const res = await adminCall('admin_set_theme', { p_background_id: null });
      if (!res.ok) return;
      theme.mine = null; applyBg(fallback()); drawDrawer();
    };
    if ($('#bg-make-default')) $('#bg-make-default').onclick = async () => {
      const id = THEME.current();
      const ok = await confirmModal({ title: 'Change the default?', bodyHtml: `<p>Everyone who hasn't picked their own background — sadhaks and admins — and the sign-in screens will show <b>${esc(THEME.get(id).name)}</b>.</p>`, confirmText: 'Make it the default' });
      if (!ok) return;
      const res = await adminCall('admin_set_default_theme', { p_background_id: id });
      toast(res.message, res.ok ? 'good' : 'error');
      if (res.ok) { theme.def = id; drawDrawer(); }
    };
  }

  let bgTimer = null;
  function pickBg(id) {
    applyBg(id);
    $all('#drawer-tiles .tile').forEach((t) => t.classList.toggle('sel', t.dataset.bg === id));
    clearTimeout(bgTimer);
    bgTimer = setTimeout(async () => {          // save only the one they settle on
      const res = await adminCall('admin_set_theme', { p_background_id: id });
      if (res.ok) { theme.mine = id; drawDrawer(); }
    }, 600);
  }

  const openDrawer = () => { drawDrawer(); $('#drawer').classList.add('open'); $('#drawer').setAttribute('aria-hidden', 'false'); };
  const closeDrawer = () => { $('#drawer').classList.remove('open'); $('#drawer').setAttribute('aria-hidden', 'true'); };
  $('#bg-btn').addEventListener('click', () => ($('#drawer').classList.contains('open') ? closeDrawer() : openDrawer()));
  $('#drawer-done').addEventListener('click', closeDrawer);
  $('#view-btn').addEventListener('click', (e) => { e.stopPropagation(); closeDrawer(); UI.viewPicture(THEME.file()); });

  let lastBg = null;
  try { lastBg = localStorage.getItem(BG_KEY); } catch (e) { /* none */ }
  applyBg(lastBg || window.APP_CONFIG.DEFAULT_BACKGROUND);

  $('#app-version').textContent = 'v' + window.APP_VERSION;   // footer, signed in only

  if (getToken()) showShell();
  else showSignIn();
  UI.showPendingNotice();
})();
