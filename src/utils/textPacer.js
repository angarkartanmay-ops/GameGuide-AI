// Models send text in lumps: nothing for half a second, then 200 characters.
// This evens it out: text is revealed at a steady pace that speeds up when the
// backlog grows, and the screen redraws about 30 times a second however many
// tokens arrive (every redraw re-reads the whole answer's markdown).

const TICK_MS = 33;
// Aim to clear whatever is waiting in about this long…
const CATCH_UP_MS = 420;
// …but never crawl.
const MIN_CHARS = 3;

/** How many characters to reveal this tick. */
export function stepSize(backlog, elapsedMs) {
  return Math.min(backlog, Math.max(MIN_CHARS, Math.ceil((backlog * elapsedMs) / CATCH_UP_MS)));
}

/** `onText(visible)` gets the full visible text each time it grows. */
export function createTextPacer(onText, { now = () => performance.now(), tickMs = TICK_MS } = {}) {
  let full = '';
  let shown = 0;
  let timer = null;
  let last = 0;
  let drained = null;

  const stop = () => { clearTimeout(timer); timer = null; };
  const settle = () => { drained?.(); drained = null; };
  const tick = () => {
    timer = null;
    const t = now();
    shown += stepSize(full.length - shown, Math.max(tickMs, t - last));
    // Never stop between the halves of an emoji.
    const c = full.charCodeAt(shown - 1);
    if (c >= 0xd800 && c <= 0xdbff && shown < full.length) shown += 1;
    last = t;
    onText(full.slice(0, shown));
    if (shown < full.length) timer = setTimeout(tick, tickMs);
    else settle();
  };

  return {
    push(chunk) {
      full += chunk;
      if (timer === null && shown < full.length) { last = now(); timer = setTimeout(tick, shown === 0 ? 0 : tickMs); }
    },
    /** The server started the answer over. */
    reset() {
      const had = shown > 0;
      stop(); full = ''; shown = 0;
      if (had) onText('');
      settle();
    },
    /** Resolves once everything received is on screen, or after `maxMs`. */
    drain(maxMs = 600) {
      if (shown >= full.length) return Promise.resolve();
      return new Promise((resolve) => {
        const cap = setTimeout(() => { drained = null; resolve(); }, maxMs);
        drained = () => { clearTimeout(cap); resolve(); };
      });
    },
    /** Show everything now (Stop was pressed) and return it. */
    flush() { stop(); if (shown < full.length) { shown = full.length; onText(full); } settle(); return full; },
    stop,
  };
}
