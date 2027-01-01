// How much the chat glows: full neon, or turned down for a long read. The
// colours are in index.css; GROUND is the one value script needs, for the
// browser's own bar.

export const THEMES = ['neon', 'dim'];
export const GROUND = { neon: '#08071a', dim: '#0c0b16' };
const KEY = 'gg.theme';

/** What the player picked, or full neon. */
export function readTheme() {
  try {
    const saved = localStorage.getItem(KEY);
    if (THEMES.includes(saved)) return saved;
  } catch { /* storage blocked: full neon */ }
  return 'neon';
}

export function saveTheme(theme) {
  try { localStorage.setItem(KEY, theme); } catch { /* holds for this visit */ }
}
