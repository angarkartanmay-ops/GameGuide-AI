// Day and night, for the chat. The colours are in index.css; GROUND is the
// one value script needs, for the browser's own bar.

export const THEMES = ['day', 'night'];
export const GROUND = { day: '#dde7f7', night: '#0c1433' };
const KEY = 'gg.theme';

/** What the player picked, or what their device asks for. */
export function readTheme() {
  try {
    const saved = localStorage.getItem(KEY);
    if (THEMES.includes(saved)) return saved;
  } catch { /* storage blocked: go by the device */ }
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'night' : 'day';
}

export function saveTheme(theme) {
  try { localStorage.setItem(KEY, theme); } catch { /* holds for this visit */ }
}
