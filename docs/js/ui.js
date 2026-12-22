// =====================================================================
// ui.js — small shared helpers for both pages.
// =====================================================================
(function () {
  // Escape text before putting it into HTML. Anything that came from
  // the database or a person (names, notes) goes through this, so a
  // name like "<script>" shows as text instead of running.
  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.from((root || document).querySelectorAll(sel)); }

  // Today's date and the current time in IST, from the phone's clock.
  // (The server re-checks with its own clock; this only pre-fills.)
  function istParts() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: window.APP_CONFIG.TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(new Date());
    const get = (t) => parts.find((p) => p.type === t).value;
    return { date: `${get('year')}-${get('month')}-${get('day')}`,
             time: `${get('hour') === '24' ? '00' : get('hour')}:${get('minute')}` };
  }

  function prettyDate(iso) {
    if (!iso) return '';
    const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN',
      { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  }

  let toastTimer = null;
  function toast(message, kind) {
    let box = $('#toast');
    if (!box) {
      box = document.createElement('div');
      box.id = 'toast';
      box.setAttribute('role', 'status');
      document.body.appendChild(box);
    }
    box.className = 'toast show ' + (kind || '');
    box.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove('show'), 3800);
  }

  // A modal that returns a promise: resolves true (confirm) or false.
  function confirmModal({ title, bodyHtml, confirmText, cancelText, danger }) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `
        <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <h2 id="modal-title">${esc(title)}</h2>
          <div class="modal-body">${bodyHtml || ''}</div>
          <div class="modal-actions">
            <button type="button" class="btn ghost" data-act="no">${esc(cancelText || 'Go back')}</button>
            <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-act="yes">${esc(confirmText || 'Confirm')}</button>
          </div>
        </div>`;
      document.body.appendChild(wrap);
      const done = (v) => { wrap.remove(); resolve(v); };
      wrap.querySelector('[data-act="yes"]').addEventListener('click', () => done(true));
      wrap.querySelector('[data-act="no"]').addEventListener('click', () => done(false));
      wrap.querySelector('[data-act="yes"]').focus();
    });
  }

  // ---------------------------------------------------------------
  // PIN boxes: 6 single-character boxes.
  //  * letters become capitals as typed
  //  * typing moves to the next box, Backspace moves back
  //  * a paste fills all 6 boxes, after removing spaces/line breaks;
  //    anything that isn't exactly 6 valid characters is refused
  // Valid characters: 2–9 and A–Z without O and I (0/O and 1/I look alike).
  // ---------------------------------------------------------------
  const PIN_CHAR = /^[2-9A-HJ-NP-Z]$/;

  function pinBoxes(container, onError) {
    container.classList.add('pin-boxes');
    container.innerHTML = Array.from({ length: 6 }, (_, i) =>
      `<input type="text" inputmode="text" autocapitalize="characters" autocomplete="one-time-code"
              maxlength="1" aria-label="PIN character ${i + 1}" spellcheck="false">`).join('');
    const boxes = $all('input', container);

    boxes.forEach((box, i) => {
      box.addEventListener('input', () => {
        const ch = box.value.toUpperCase().replace(/\s/g, '').slice(-1);
        if (ch && !PIN_CHAR.test(ch)) {
          box.value = '';
          onError && onError('PINs use 2–9 and capital letters (no 0, O, 1 or I).');
          return;
        }
        box.value = ch;
        if (ch && i < 5) boxes[i + 1].focus();
      });
      box.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' && !box.value && i > 0) boxes[i - 1].focus();
      });
      box.addEventListener('paste', (e) => {
        e.preventDefault();
        const text = (e.clipboardData || window.clipboardData).getData('text');
        const clean = text.replace(/\s/g, '').toUpperCase();
        if (clean.length !== 6 || ![...clean].every((c) => PIN_CHAR.test(c))) {
          onError && onError('Paste exactly 6 PIN characters.');
          return;
        }
        boxes.forEach((b, j) => { b.value = clean[j]; });
        boxes[5].focus();
      });
    });

    return {
      value: () => boxes.map((b) => b.value).join(''),
      clear: () => { boxes.forEach((b) => { b.value = ''; }); if (!boxes[0].disabled) boxes[0].focus(); },
      focus: () => boxes[0].focus(),
      // Greyed out: the boxes can't be typed in until enabled again.
      setDisabled: (off) => { boxes.forEach((b) => { b.disabled = off; if (off) b.value = ''; }); }
    };
  }

  // -------------------------------------------------------------------
  // Glass dropdowns. The phone's own dropdown list can't be styled (it
  // comes out as a sharp black box), so each <select> gets a rounded
  // button and a rounded glass list. The real <select> stays in the page,
  // hidden, and still holds the value and fires 'change', so the rest of
  // the code doesn't change.
  // -------------------------------------------------------------------
  let openList = null;
  function closeList(focusBack) {
    if (!openList) return;
    const { list, btn } = openList;
    list.remove(); btn.setAttribute('aria-expanded', 'false');
    openList = null;
    if (focusBack) btn.focus();
  }
  function syncSelect(sel) {
    const btn = sel._gbtn;
    if (!btn) return;
    // Change only what differs: every change here is itself watched.
    const opt = sel.options[sel.selectedIndex];
    const text = opt ? opt.textContent : '';
    const span = btn.querySelector('.gsel-text');
    if (span.textContent !== text) span.textContent = text;
    const off = sel.disabled || !sel.options.length;
    if (btn.disabled !== off) btn.disabled = off;
  }
  function openSelect(sel) {
    if (openList && openList.sel === sel) { closeList(true); return; }
    closeList(false);
    const btn = sel._gbtn;
    const list = document.createElement('div');
    list.className = 'gsel-list';
    list.setAttribute('role', 'listbox');
    list.innerHTML = Array.from(sel.options).map((o, i) =>
      `<button type="button" role="option" class="gsel-opt${i === sel.selectedIndex ? ' sel' : ''}" data-i="${i}"
        aria-selected="${i === sel.selectedIndex}" ${o.disabled ? 'disabled' : ''}>${esc(o.textContent)}</button>`).join('');
    document.body.appendChild(list);
    // Below the button, or above it when there's more room there.
    const r = btn.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 12, above = r.top - 12;
    const maxH = Math.min(320, Math.max(below, above));
    list.style.left = Math.max(8, r.left) + 'px';
    list.style.width = Math.min(r.width, window.innerWidth - 16) + 'px';
    list.style.maxHeight = maxH + 'px';
    if (below >= Math.min(220, list.scrollHeight) || below >= above) list.style.top = (r.bottom + 6) + 'px';
    else list.style.bottom = (window.innerHeight - r.top + 6) + 'px';
    btn.setAttribute('aria-expanded', 'true');
    openList = { list, btn, sel };
    const cur = list.querySelector('.gsel-opt.sel') || list.querySelector('.gsel-opt');
    // Scroll only the list (scrollIntoView could move the page, which closes it).
    if (cur) { list.scrollTop = Math.max(0, cur.offsetTop - list.clientHeight / 2); cur.focus({ preventScroll: true }); }
    list.addEventListener('click', (e) => {
      const b = e.target.closest('.gsel-opt');
      if (!b || b.disabled) return;
      const i = Number(b.dataset.i);
      closeList(true);
      if (i !== sel.selectedIndex) {
        sel.selectedIndex = i;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      syncSelect(sel);
    });
    list.addEventListener('keydown', (e) => {
      const opts = Array.from(list.querySelectorAll('.gsel-opt:not([disabled])'));
      const at = opts.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); (opts[at + 1] || opts[0]).focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); (opts[at - 1] || opts[opts.length - 1]).focus(); }
      else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closeList(true); }
    });
  }
  function enhanceSelect(sel) {
    if (sel._gbtn || sel.hasAttribute('data-native')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gsel-btn';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = '<span class="gsel-text"></span><svg class="gsel-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
    if (sel.id) {
      // Tapping the field's label opens the list.
      document.querySelectorAll(`label[for="${CSS.escape(sel.id)}"]`).forEach((l) => l.addEventListener('click', (e) => { e.preventDefault(); btn.focus(); }));
      if (sel.getAttribute('aria-label')) btn.setAttribute('aria-label', sel.getAttribute('aria-label'));
    }
    sel._gbtn = btn;
    sel.classList.add('gsel-native');
    sel.tabIndex = -1;
    sel.setAttribute('aria-hidden', 'true');
    sel.after(btn);
    btn.addEventListener('click', () => openSelect(sel));
    sel.addEventListener('change', () => syncSelect(sel));
    syncSelect(sel);
  }
  function refreshSelects() {
    document.querySelectorAll('select').forEach((sel) => { enhanceSelect(sel); syncSelect(sel); });
  }
  new MutationObserver(refreshSelects).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
  document.addEventListener('DOMContentLoaded', refreshSelects);
  document.addEventListener('pointerdown', (e) => {
    if (openList && !openList.list.contains(e.target) && !openList.btn.contains(e.target)) closeList(false);
  }, true);
  window.addEventListener('resize', () => closeList(false));
  window.addEventListener('scroll', (e) => { if (openList && !openList.list.contains(e.target)) closeList(false); }, true);

  // -------------------------------------------------------------------
  // The picture on its own: the whole original, fitted to the screen (not
  // the zoomed, softened copy behind the page), over a dim blurred copy.
  // Any tap or Esc closes it.
  // -------------------------------------------------------------------
  function viewPicture(file) {
    const v = document.createElement('div');
    v.className = 'viewer';
    v.setAttribute('role', 'dialog');
    v.setAttribute('aria-label', 'The picture');
    v.innerHTML = `<div class="viewer-back" style="background-image:url('${esc(file)}')"></div>
      <img src="${esc(file)}" alt="">
      <div class="view-hint">Tap anywhere to come back</div>`;
    document.body.appendChild(v);
    document.body.classList.add('viewing');
    const close = () => {
      v.remove(); document.body.classList.remove('viewing');
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    v.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
  }

  // -------------------------------------------------------------------
  // The night-arch pieces every screen is built from.
  // -------------------------------------------------------------------
  // The header (centred, in the picture's colour) and the arch below it.
  function hero(inner, archHeight) {
    return `<section class="hero">${inner}</section>${arch(archHeight || 48)}`;
  }
  let archNo = 0;
  function arch(h) {
    const id = 'arch-' + (++archNo);
    return `<svg class="arch" height="${h}" viewBox="0 0 390 ${h}" preserveAspectRatio="none" aria-hidden="true">
      <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" style="stop-color: rgb(var(--head-band))"></stop>
        <stop offset="1" style="stop-color: rgb(var(--head-band)); stop-opacity: 0.4"></stop>
      </linearGradient></defs>
      <path d="M0 0H390V${h - 2}C290 ${Math.round(h * 0.3)} 100 ${Math.round(h * 0.3)} 0 ${h - 2}Z" fill="url(#${id})"></path></svg>`;
  }
  // A progress ring with the percentage in the middle.
  function ring(pct, size, stroke, font) {
    // The number can pass 100 (above the target); the circle stops full.
    const raw = Math.max(0, Number(pct) || 0), p = Math.min(100, raw);
    const r = (size - stroke) / 2, c = 2 * Math.PI * r;
    const shown = raw > 0 && raw < 1 ? '<1' : String(Math.floor(raw));
    return `<span class="ring" style="width:${size}px;height:${size}px" role="img" aria-label="${shown}% done">
      <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
        <circle class="ring-track" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="${stroke}"></circle>
        <circle class="ring-fill" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="${stroke}" stroke-linecap="round" ${p > 0 ? '' : 'stroke-opacity="0"'}
          stroke-dasharray="${(c * p / 100).toFixed(1)} ${c.toFixed(1)}"></circle></svg>
      <b style="font-size:${font}px" aria-hidden="true">${shown}%</b></span>`;
  }
  const ICONS = {
    back: '<path d="M15 18l-6-6 6-6"/>',
    cal: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/>',
    done: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.5L16 9.5"/>',
    chev: '<path d="M9 6l6 6-6 6"/>'
  };
  function icon(name) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  }

  // Reload (sign-out, ended session) so the next sign-in runs the newest
  // version; a message survives the reload once, via this tab's storage.
  function reloadWithNotice(message, kind) {
    try { sessionStorage.setItem('nikunj_notice', JSON.stringify({ message, kind })); } catch (e) {}
    location.reload();
  }
  function showPendingNotice() {
    try {
      const n = JSON.parse(sessionStorage.getItem('nikunj_notice'));
      sessionStorage.removeItem('nikunj_notice');
      if (n) toast(n.message, n.kind);
    } catch (e) {}
  }

  window.UI = { esc, $, $all, istParts, prettyDate, toast, confirmModal, pinBoxes, viewPicture, hero, arch, ring, icon,
                reloadWithNotice, showPendingNotice };
})();
