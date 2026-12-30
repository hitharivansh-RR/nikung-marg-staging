// =====================================================================
// api.js — talking to the Postgres functions.
//
// Every call is a POST to  <project>/rest/v1/rpc/<function_name>
// with the function's arguments as JSON. The functions always answer
// { ok, code, message, data }.
// =====================================================================
(function () {
  const cfg = window.APP_CONFIG;

  async function call(fn, params) {
    try {
      const res = await fetch(`${cfg.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: cfg.SUPABASE_KEY
        },
        body: JSON.stringify(params || {})
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body.code === '42501') {   // the database is closed for a release (close_site.sql)
          return { ok: false, code: 'site_closed',
                   message: "Website is down for a short update. We'll be back shortly.", data: {} };
        }
        return { ok: false, code: 'http_' + res.status,
                 message: 'Something went wrong on the server. Please try again.', data: {} };
      }
      return await res.json();
    } catch (err) {
      return { ok: false, code: 'network',
               message: 'Could not reach the server. Check your connection and try again.', data: {} };
    }
  }

  // ---------------------------------------------------------------
  // Browser event log: events are queued and sent in small batches,
  // so logging never slows down a tap. Server events (sign-in, submit
  // results) are logged by the database itself.
  // ---------------------------------------------------------------
  const queue = [];
  let tokenGetter = () => null;
  let timer = null;

  function track(eventType, target, payload, outcome, errorCode, errorMessage) {
    queue.push({
      event_type: eventType, target: target || null, payload: payload || null,
      outcome: outcome || 'ok', error_code: errorCode || null, error_message: errorMessage || null
    });
    if (queue.length >= 20) flush();
    else if (!timer) timer = setTimeout(flush, 4000);
  }

  function flush(useBeacon) {
    clearTimeout(timer); timer = null;
    const token = tokenGetter();
    if (!token || queue.length === 0) { queue.length = 0; return; }
    const batch = queue.splice(0, 50);
    const body = JSON.stringify({ p_token: token, p_events: batch });
    const url = `${cfg.SUPABASE_URL}/rest/v1/rpc/log_events`;
    // keepalive lets the request finish even if the page is closing
    fetch(url, {
      method: 'POST', keepalive: !!useBeacon,
      headers: { 'Content-Type': 'application/json', apikey: cfg.SUPABASE_KEY },
      body
    }).catch(() => {});
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush(true);
  });

  window.API = {
    call, track, flush,
    setTokenGetter(fn) { tokenGetter = fn; }
  };
})();
