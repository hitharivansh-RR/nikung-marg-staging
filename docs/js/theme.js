// =====================================================================
// theme.js — puts a background on the page and colours the page to match.
//   THEME.apply('lotus-pond')  → background, header colours, accent, light/dark
// The background sits in its own fixed layer (#bg) behind everything.
// =====================================================================
(function () {
  const list = window.BACKGROUNDS;
  const byId = (id) => list.find((b) => b.id === id);

  function layer() {
    let bg = document.getElementById('bg');
    if (!bg) {
      bg = document.createElement('div');
      bg.id = 'bg';
      bg.setAttribute('aria-hidden', 'true');
      document.body.prepend(bg);
    }
    return bg;
  }

  function apply(id) {
    const b = byId(id) || byId(window.APP_CONFIG.DEFAULT_BACKGROUND) || list[0];
    const bg = layer();
    // Load first, then swap, so the old picture never flashes to blank.
    const file = fileOf(b);
    const img = new Image();
    img.onload = () => {
      // Two pictures can be loading at once (the built-in default, then the
      // head admin's default a moment later). Only the one still wanted may
      // be shown, whichever finishes loading last.
      if (current !== b.id) return;
      bg.style.backgroundImage = `url("${file}")`;
      bg.classList.add('ready');
    };
    img.src = file;
    // The page takes its colours from the picture (see backgrounds.js).
    const root = document.documentElement.style;
    root.setProperty('--accent', b.accent);
    root.setProperty('--head-top', b.top);
    root.setProperty('--head-band', b.band);
    root.setProperty('--haze', b.haze);
    root.setProperty('--dim-a', String(b.dim[0]));
    root.setProperty('--dim-b', String(b.dim[1]));
    document.body.dataset.mode = b.mode;
    // The phone's own status bar takes the header colour too.
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', b.top);
    current = b.id;
    return b.id;
  }

  let current = null;
  function fileOf(b) { return `img/bg/${b.file || b.id + '.webp'}`; }

  window.THEME = {
    apply,
    current: () => current,
    list: () => list.slice(),
    get: byId,
    // The picture file for a background (the current one if no id given).
    file: (id) => fileOf(byId(id || current) || list[0])
  };
})();
