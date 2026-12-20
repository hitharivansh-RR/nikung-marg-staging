// =====================================================================
// config.js — the only two values that connect this page to Supabase.
//
// Both are PUBLIC by design: anyone can see them in the page source.
// That is safe because the browser can only call our approved
// Postgres functions; every table is locked.
//
// Never put here: the database password, the service_role / secret key,
// the gate passphrase, or the admin password.
//
// Find both with the Connect button on your Supabase project's page
// (the key is also under Settings → API Keys):
//   SUPABASE_URL:  the Project URL, like https://abcd1234.supabase.co
//   SUPABASE_KEY:  the publishable key (starts with sb_publishable_).
//                  Never the secret key (sb_secret_).
// =====================================================================
window.APP_CONFIG = {
  SUPABASE_URL: 'https://ykzlrbultqdgukkvxeqr.supabase.co',
  SUPABASE_KEY: 'sb_publishable_tlWA4xW6PAjkVd61F8QXYQ_YMBFt6J5',
  TIME_ZONE: 'Asia/Kolkata',
  LARGE_COUNT_CONFIRM: 50000,  // a line above this needs its own confirmation

  // Background shown before sign-in (gate, login, sign-up) and to anyone
  // who hasn't chosen one yet. Must be an id from js/backgrounds.js.
  DEFAULT_BACKGROUND: 'flute-meadow'
};
