// The one question every animation asks first: is motion welcome here? And
// scrolling to a section. Scroll effects themselves are CSS scroll timelines
// (site.css) and the landing's 3D layer (site/scene).
//
// "Calm" means the visitor asked for reduced motion OR usePerfMode found a
// slow device (it sets <html data-low-power> for either). Calm pages get
// their final, fully readable state. Phones also report reduced motion while
// saving battery, so the footer offers to switch motion on for this site.

import { useSyncExternalStore } from 'react';

const REDUCE_MQ = '(prefers-reduced-motion: reduce)';
const FORCE_KEY = 'gg.motion';
const listeners = new Set();

// ?motion=on switches it on from a link, which is also how to see the 3D
// layer on a machine that draws it in software (a test browser).
try {
  if (new URLSearchParams(window.location.search).get('motion') === 'on') window.localStorage.setItem(FORCE_KEY, '1');
} catch { /* no window, or storage blocked */ }

export function motionForced() {
  try { return window.localStorage.getItem(FORCE_KEY) === '1'; } catch { return false; }
}

export function setMotionForced(on) {
  try {
    if (on) window.localStorage.setItem(FORCE_KEY, '1');
    else window.localStorage.removeItem(FORCE_KEY);
  } catch { /* storage blocked: nothing to remember */ }
  listeners.forEach(fn => fn());
}

function readCalm() {
  if (typeof window === 'undefined') return true;
  if (motionForced()) return false;
  return window.matchMedia(REDUCE_MQ).matches || document.documentElement.hasAttribute('data-low-power');
}

function subscribeCalm(onChange) {
  const mq = window.matchMedia(REDUCE_MQ);
  mq.addEventListener('change', onChange);
  const mo = new MutationObserver(onChange);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-low-power'] });
  listeners.add(onChange);
  return () => { mq.removeEventListener('change', onChange); mo.disconnect(); listeners.delete(onChange); };
}

export function useCalm() {
  return useSyncExternalStore(subscribeCalm, readCalm, () => true);
}

/** Can this device draw the 3D layer without it costing the page? */
export function canDraw3d() {
  if (typeof document === 'undefined') return false;
  const forced = motionForced();
  if (!forced && window.matchMedia(REDUCE_MQ).matches) return false;
  if (!forced && (navigator.connection?.saveData || (navigator.deviceMemory || 8) < 3)) return false;
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return false;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '').toLowerCase();
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return forced || !/swiftshader|llvmpipe|software|basic render/.test(name);
  } catch {
    return false;
  }
}

/**
 * Scroll to a section without touching the URL: the app's router reads any
 * "#x" as a page, so in-page anchors would strand a reload.
 */
export function scrollToId(id) {
  const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
  if (!el) return;
  el.scrollIntoView({ behavior: readCalm() ? 'auto' : 'smooth', block: 'start' });
  // Move focus for keyboard and screen-reader users without a second jump.
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
}
