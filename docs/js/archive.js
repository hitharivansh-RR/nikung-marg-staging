// =====================================================================
// archive.js — turns an archived task into a file to keep.
//
// ARCHIVE.build(data) takes what admin_archive_get handed over
// (summary, entries, events) and returns two versions of one document:
//   md    Markdown. Tables are padded into straight columns, so the file
//         also reads cleanly as plain text in a browser tab.
//   html  The same content as a web page (no internet needed to open it).
// =====================================================================
(function () {
  const formatIN = (n) => window.NUM.formatIN(n);

  // "2026-11-30" → "30 Nov 2026"
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function day(iso) {
    if (!iso) return '';
    const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
    return `${d} ${MON[m - 1]} ${y}`;
  }
  // a timestamp → "30 Nov 2026, 21:39 IST"
  const IST = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  function istTime(ts) {
    const d = new Date(ts);
    if (isNaN(d)) return String(ts || '');
    const p = Object.fromEntries(IST.formatToParts(d).map((x) => [x.type, x.value]));
    return `${Number(p.day)} ${p.month} ${p.year}, ${p.hour}:${p.minute} IST`;
  }
  const hm = (t) => String(t || '').slice(0, 5);
  const pts = (n) => formatIN(Math.round(Number(n) * 100) / 100);

  // ---------------------------------------------------------------
  // The document, as a list of blocks both versions are made from.
  // ---------------------------------------------------------------
  function model(data) {
    const { summary: s, entries, events } = data;
    const t = s.task;
    const c = s.counts || {};
    const target = Number(t.target_points);
    const reached = s.people.filter((p) => p.reached_on).length;
    const totalPts = s.people.reduce((a, p) => a + Number(p.total_points), 0);
    const B = [];

    B.push({ h: 1, text: `Archive: ${t.title} · ${day(t.start_date)} – ${day(t.end_date)}` });
    B.push({ p: `Made by ${s.made_by} on ${istTime(s.made_at)}, from the Nikunj Marg admin portal. ` +
                `After this file was made, the task and the records below were removed from the database.` });

    B.push({ h: 2, text: 'Task', id: 'task' });
    B.push({ table: true, head: ['Item', 'Value'], rows: [
      ['Category', t.category],
      ['Title', t.title],
      ['Dates', `${day(t.start_date)} – ${day(t.end_date)}`],
      ['Target per person', `${formatIN(target)} points`],
      ['Entries allowed per date', String(t.max_submissions_per_day)],
      ['Back-dating', t.backdate_entry_allowed ? (t.lock_date ? `On, locked up to ${day(t.lock_date)}` : 'On') : 'Off'],
      ['Points follow later changes', t.recalc_on_change ? 'Yes' : 'No']
    ] });
    B.push({ table: true, head: ['Jap type', 'Points each'], num: [1],
             rows: t.entry_types.map((e) => [e.name, pts(e.points)]) });

    B.push({ h: 2, text: 'Summary', id: 'summary' });
    B.push({ table: true, head: ['Sadhaks', 'Reached target', 'Entries', 'Entry lines', 'Total points', 'Log events'],
             num: [0, 1, 2, 3, 4, 5],
             rows: [[formatIN(s.people.length), formatIN(reached), formatIN(entries.length),
                     formatIN(entries.reduce((a, e) => a + e.lines.length, 0)), pts(totalPts), formatIN(events.length)]] });

    B.push({ h: 2, text: 'Progress', id: 'progress' });
    B.push({ table: true,
      head: ['#', 'Sadhak', 'Email', 'WhatsApp group', 'WhatsApp name', 'Status', 'Joined', 'Total points', 'Done', 'Target reached', 'Entries'],
      num: [0, 7, 8, 10],
      rows: s.people.slice().sort((a, b) => Number(b.total_points) - Number(a.total_points)
                                      || a.user_name.localeCompare(b.user_name, 'en', { numeric: true })).map((p, i) => [String(i + 1), p.user_name, p.email, p.whatsapp_group || '', p.whatsapp_name || '',
        p.status + (p.label ? ` (${p.label})` : ''), p.joined_at ? day(String(p.joined_at).slice(0, 10)) : '',
        pts(p.total_points), target > 0 ? `${Math.round(Number(p.total_points) * 1000 / target) / 10}%` : '',
        p.reached_on ? day(p.reached_on) : '—', formatIN(p.entries)]) });

    // Entries, one table per sadhak, in date order.
    B.push({ h: 2, text: 'Entries', id: 'entries' });
    B.push({ p: 'Every entry, grouped by sadhak. Date and time are the ones the sadhak chose; "Sent" is when it reached the server (IST).' });
    const bySadhak = new Map();
    entries.forEach((e) => {
      const k = e.email;
      if (!bySadhak.has(k)) bySadhak.set(k, { name: e.user_name, email: e.email, rows: [], total: 0, n: 0 });
      const g = bySadhak.get(k);
      g.n += 1;
      e.lines.forEach((l, i) => {
        g.total += Number(l.points);
        g.rows.push([i ? '' : day(e.chosen_date), i ? '' : hm(e.chosen_time), i ? '' : istTime(e.received_at),
                     l.type, formatIN(l.count), pts(l.points), l.detail || '']);
      });
    });
    if (!bySadhak.size) B.push({ p: 'No entries.' });
    [...bySadhak.values()].sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })).forEach((g) => {
      B.push({ h: 3, text: `${g.name} · ${g.email} — ${formatIN(g.n)} entries · ${pts(g.total)} points` });
      B.push({ table: true, head: ['Date', 'Time', 'Sent', 'Jap type', 'Count', 'Points', 'Note'], num: [4, 5], rows: g.rows });
    });

    // The activity log.
    B.push({ h: 2, text: 'Activity log', id: 'log' });
    B.push({ p: `${formatIN(events.length)} events from ${day(t.start_date)} 00:00 to ${day(t.end_date)} 23:59 IST: ` +
                `those of this task's sadhaks, of admins, and before sign-in, plus any naming this task. Oldest first. ` +
                `Events that another task still needed were left in the database as well.` });
    B.push({ table: true,
      head: ['When (IST)', 'Who', 'Event', 'Affected', 'Outcome', 'Session', 'Details'],
      rows: events.map((e) => [
        e.at,
        e.who ? e.who + (e.label ? ` · ${e.label}` : '') : '(before sign-in)',
        `${e.source} · ${e.event}${e.target && !e.affected ? ` · ${e.target}` : ''}`,
        e.affected || '',
        e.outcome + (e.error_code ? ` · ${e.error_code}` : '') + (e.error_message ? ` · ${e.error_message}` : ''),
        e.session ? `${String(e.session).slice(0, 8)} #${e.seq ?? ''}` : '',
        e.payload ? JSON.stringify(e.payload) : ''
      ]) });
    return B;
  }

  // ---------------------------------------------------------------
  // Markdown, with straight columns.
  // ---------------------------------------------------------------
  const SEG = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null;
  // How many monospace columns a cell takes: emoji and wide East Asian
  // characters take two, a Hindi syllable one.
  function width(s) {
    if (/^[\u0020-\u02FF\u2010-\u2027]*$/.test(s)) return s.length;   // Latin letters and punctuation: quick
    let w = 0;
    const parts = SEG ? Array.from(SEG.segment(s), (x) => x.segment) : Array.from(s);
    for (const g of parts) {
      if (/\p{Extended_Pictographic}/u.test(g) || /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(g)) w += 2;
      else if (!/^\p{M}+$/u.test(g)) w += 1;
    }
    return w;
  }
  const cellMd = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  const MAX_PAD = 48;   // a very long cell doesn't push every row out

  function tableMd(b) {
    const rows = [b.head, ...b.rows].map((r) => r.map(cellMd));
    const last = b.head.length - 1;
    // column widths (a loop, not Math.max(...): a log can have 100,000+ rows)
    const w = b.head.map((_, i) => {
      if (i === last) return 3;
      let m = 3;
      for (const r of rows) { m = Math.max(m, width(r[i] || '')); if (m >= MAX_PAD) return MAX_PAD; }
      return m;
    });
    const num = new Set(b.num || []);
    const pad = (s, i) => {
      if (i === last) return s;                       // the last column isn't padded
      const gap = ' '.repeat(Math.max(0, w[i] - width(s)));
      return num.has(i) ? gap + s : s + gap;
    };
    const line = (r) => ('| ' + r.map(pad).join(' | ')).trimEnd();
    const rule = '| ' + w.map((n, i) => (num.has(i) ? '-'.repeat(Math.max(3, i === last ? 3 : n) - 1) + ':' : '-'.repeat(i === last ? 3 : n))).join(' | ');
    return [line(rows[0]), rule, ...rows.slice(1).map(line)].join('\n');
  }

  function toMarkdown(B) {
    return B.map((b) => {
      if (b.h) return '#'.repeat(b.h) + ' ' + b.text;
      if (b.p) return b.p;
      return tableMd(b);
    }).join('\n\n') + '\n';
  }

  // ---------------------------------------------------------------
  // A web page with the same content. The data sits in the page as
  // JSON and a small script draws it: big tables show 200 rows at a
  // time with a filter box, and each sadhak's entries open on a tap,
  // so even a month of logs opens quickly on a phone.
  // ---------------------------------------------------------------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const VIEWER = `
(function () {
  var B = JSON.parse(document.getElementById('archive-data').textContent);
  var main = document.querySelector('main'), nav = document.querySelector('nav');
  var fmt = new Intl.NumberFormat('en-IN');
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function rowsTable(b, rows) {
    var wrap = el('div', 'tw'), t = el('table'), thead = el('thead'), tr = el('tr'), num = {};
    (b.num || []).forEach(function (i) { num[i] = 1; });
    b.head.forEach(function (h, i) { tr.appendChild(el('th', num[i] ? 'n' : '', h)); });
    thead.appendChild(tr); t.appendChild(thead);
    var tb = el('tbody');
    rows.forEach(function (r) { var row = el('tr'); r.forEach(function (v, i) { row.appendChild(el('td', num[i] ? 'n' : '', v)); }); tb.appendChild(row); });
    t.appendChild(tb); wrap.appendChild(t); return wrap;
  }
  function pagedTable(b) {
    var box = el('div'), bar = el('div', 'bar'), q = el('input'), prev = el('button', '', '‹ Previous'), next = el('button', '', 'Next ›'), info = el('span', 'info');
    q.type = 'search'; q.placeholder = 'Filter rows (name, email, event…)';
    bar.appendChild(q); bar.appendChild(prev); bar.appendChild(info); bar.appendChild(next); box.appendChild(bar);
    var slot = el('div'); box.appendChild(slot);
    var all = b.rows, rows = all, start = 0, SIZE = 200, keys = null;
    function draw() {
      slot.innerHTML = '';
      slot.appendChild(rowsTable(b, rows.slice(start, start + SIZE)));
      info.textContent = rows.length ? 'Rows ' + fmt.format(start + 1) + '–' + fmt.format(Math.min(start + SIZE, rows.length)) + ' of ' + fmt.format(rows.length) : 'No rows match';
      prev.disabled = start === 0; next.disabled = start + SIZE >= rows.length;
    }
    prev.onclick = function () { start = Math.max(0, start - SIZE); draw(); box.scrollIntoView(); };
    next.onclick = function () { start += SIZE; draw(); box.scrollIntoView(); };
    var timer = null;
    q.oninput = function () {
      clearTimeout(timer);
      timer = setTimeout(function () {
        var s = q.value.trim().toLowerCase();
        if (!keys) keys = all.map(function (r) { return r.join(' ').toLowerCase(); });
        rows = s ? all.filter(function (r, i) { return keys[i].indexOf(s) !== -1; }) : all;
        start = 0; draw();
      }, 200);
    };
    draw(); return box;
  }
  for (var i = 0; i < B.length; i++) {
    var b = B[i];
    if (b.h === 3 && B[i + 1] && B[i + 1].table) {          // a sadhak's entries: open on a tap
      var d = el('details'), sum = el('summary', '', b.text), t = B[i + 1];
      d.appendChild(sum);
      d.addEventListener('toggle', (function (d, t) { return function () { if (d.open && !d.dataset.done) { d.dataset.done = 1; d.appendChild(rowsTable(t, t.rows)); } }; })(d, t));
      main.appendChild(d); i++; continue;
    }
    if (b.h) {
      var h = el('h' + b.h, '', b.text); if (b.id) { h.id = b.id; var a = el('a', '', b.text); a.href = '#' + b.id; nav.appendChild(a); }
      main.appendChild(h);
    } else if (b.p) main.appendChild(el('p', '', b.p));
    else main.appendChild(b.rows.length > 300 ? pagedTable(b) : rowsTable(b, b.rows));
  }
})();`;

  function toHtml(B, title) {
    const json = JSON.stringify(B).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
  body { font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #1f2420; background: #f7f5ef; margin: 0; }
  main { max-width: 1200px; margin: 0 auto; padding: 8px 18px 60px; }
  h1 { font-size: 22px; margin: 14px 0 6px; } h2 { font-size: 18px; margin: 34px 0 10px; padding-top: 8px; border-top: 1px solid #ddd6c6; }
  p { color: #4a4f47; max-width: 80ch; }
  nav { position: sticky; top: 0; background: #f7f5ef; padding: 10px 18px; display: flex; gap: 16px; flex-wrap: wrap; border-bottom: 1px solid #ddd6c6; z-index: 2; }
  nav a { color: #2f5d46; text-decoration: none; font-weight: 600; }
  .tw { overflow-x: auto; background: #fff; border: 1px solid #e3ddd0; border-radius: 10px; margin: 8px 0; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { padding: 6px 10px; text-align: left; vertical-align: top; border-bottom: 1px solid #eee8dc; }
  th { background: #efeadf; white-space: nowrap; }
  td { white-space: nowrap; } td:last-child { white-space: normal; min-width: 220px; word-break: break-word; color: #5b5f57; }
  .n { text-align: right; font-variant-numeric: tabular-nums; }
  tbody tr:nth-child(even) td { background: #fbfaf6; }
  details { background: #fff; border: 1px solid #e3ddd0; border-radius: 10px; margin: 6px 0; padding: 0 12px; }
  summary { cursor: pointer; padding: 10px 0; font-weight: 600; }
  details .tw { border: none; margin: 0 -12px; border-radius: 0 0 10px 10px; border-top: 1px solid #eee8dc; }
  .bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 8px 0; }
  .bar input { flex: 1 1 240px; padding: 8px 10px; border: 1px solid #cfc8b8; border-radius: 8px; font: inherit; }
  .bar button { padding: 8px 12px; border: 1px solid #cfc8b8; border-radius: 8px; background: #fff; font: inherit; cursor: pointer; }
  .bar button:disabled { opacity: 0.4; cursor: default; }
  .info { color: #5b5f57; font-variant-numeric: tabular-nums; }
  noscript p { background: #fff3cd; padding: 10px; border-radius: 8px; }
</style></head>
<body>
<nav></nav>
<main><noscript><p>This page needs JavaScript to show the archive. The .md file has the same content as plain text.</p></noscript></main>
<script id="archive-data" type="application/json">${json}</script>
<script>${VIEWER}</script>
</body></html>
`;
  }

  function build(data) {
    const B = model(data);
    const t = data.summary.task;
    const title = `Archive ${t.title} ${t.start_date} to ${t.end_date}`;
    const name = title.replace(/[^\w\u0900-\u097F-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
    return { md: toMarkdown(B), html: toHtml(B, title.replace(/ to /, ' – ')), name };
  }

  window.ARCHIVE = { build };
})();
