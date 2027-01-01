import { useEffect, useRef, useState } from 'react';
import { canDraw3d, motionForced } from '../../site/motion';
import { vivid } from '../../utils/accent';
import { BEAT_RANGES } from '../../site/beats';

const within = (p, ms) => Promise.race([p, new Promise(r => setTimeout(r, ms))]);
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));

const loadArt = (url) => new Promise((resolve) => {
  if (!url) { resolve(null); return; }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => resolve(img);
  img.onerror = () => resolve(null);
  img.src = url;
});

/**
 * Runs the landing's 3D layer: loads it after the page has painted, feeds it
 * the scroll position, and shows the caption that belongs to it. Everything
 * per-frame is written straight to the DOM; React only hears `mode`:
 *   'wait' (still deciding) → 'gl' (drawn) or 'flat' (the page on its own).
 */
export default function useStage({ rootRef, game, line, calm }) {
  const [mode, setMode] = useState('wait');
  const sceneRef = useRef(null);
  const label = useRef({ art: null, url: null, line });

  useEffect(() => {
    const root = rootRef.current;
    // `calm` also covers a slow frame-rate probe, which the scene answers by
    // drawing less; only a real wish for less motion turns it off.
    if (!root || !canDraw3d()) { setMode('flat'); return undefined; }
    const $ = (s) => root.querySelector(s);
    const canvas = $('.s-gl');
    const ride = $('.s-ride');
    const hero = $('.s-ride .s-hero');
    const walk = $('.s-walk');
    const last = $('.s-last');
    const near = $('.s-ride .s-hang');
    const kit = $('.s-kit');
    const kitBox = $('.s-kit__pad');
    const kitItems = [...root.querySelectorAll('.s-kit__list > li')];
    const beats = [...root.querySelectorAll('.s-beats > li')];
    const stop = new AbortController();
    const on = { signal: stop.signal, passive: true };
    let scene = null;
    let raf = 0;
    let then = 0;
    let p = null;
    let y0 = window.scrollY;
    let shown = -2;
    let at = 0;
    let turn = null;
    let dead = false;

    const fail = () => {
      cancelAnimationFrame(raf);
      scene?.dispose();
      scene = sceneRef.current = null;
      canvas.style.transform = '';
      if (hero) { hero.removeAttribute('style'); hero.inert = false; }
      if (!dead) setMode('flat');
    };

    const tick = (now) => {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(0.1, (now - then) / 1000 || 0.016);
      then = now;
      if (!scene) return;
      const r = ride.getBoundingClientRect();
      const vh = window.innerHeight;
      const goal = clamp(-r.top / Math.max(1, r.height - vh));
      if (p === null) p = goal;
      p = Math.abs(goal - p) < 0.0003 ? goal : p + (goal - p) * (1 - Math.exp(-dt * 6.5));

      const n = BEAT_RANGES.findIndex(([a, b]) => p >= a && p < b);
      if (n !== shown) {
        shown = n;
        beats.forEach((el, i) => {
          el.classList.toggle('is-on', i === n);
          el.classList.toggle('is-past', n === -1 ? p > BEAT_RANGES[i][1] : i < n);
        });
      }
      const o = 1 - clamp((p - 0.018) / 0.035);
      hero.style.opacity = o;
      hero.style.translate = `${(o - 1) * 70}px 0`;
      hero.style.visibility = o > 0 ? '' : 'hidden';
      hero.inert = o < 0.4;
      if (walk) walk.style.opacity = o;

      const speed = clamp((window.scrollY - y0) / vh / dt, -1.5, 1.5);
      y0 = window.scrollY;
      const e = last.getBoundingClientRect();
      const end = e.top < vh && e.bottom > 0;
      // In the closing the drawing travels with the section, so its horizon
      // stays under the same words all the way through.
      const lift = end ? e.top : 0;
      if (lift !== at) { at = lift; canvas.style.transform = lift ? `translateY(${lift}px)` : ''; }

      // "Also in your bag": the controller, turned to whatever is being read.
      const k = kit?.getBoundingClientRect();
      if (k && k.top < vh && k.bottom > 0 && r.bottom <= 0 && !end) {
        const narrow = window.innerWidth <= 820;
        const eye = vh * (narrow ? 0.62 : 0.5);
        const rows = kitItems.map(el => el.getBoundingClientRect());
        const goalAt = clamp(rows.reduce((sum, b) => sum + clamp((eye - b.top) / b.height), 0) - 0.5, 0, rows.length - 1);
        turn = turn === null ? goalAt : turn + (goalAt - turn) * (1 - Math.exp(-dt * 7));
        kitItems.forEach((el, i) => el.classList.toggle('is-on', rows[i].top <= eye && rows[i].bottom > (narrow ? vh * 0.8 : eye)));
        const box = kitBox.getBoundingClientRect();
        const open = clamp((vh * 0.9 - k.top) / (vh * 1.1)) * clamp((k.bottom - vh * 0.55) / (vh * 0.45));
        scene.frame(dt, { p: 1, rect: null, speed, kit: { rect: box, at: turn, open } });
        return;
      }
      if (r.bottom <= 0 && !end) return; // nothing of it is on screen
      const box = (end ? last.querySelector('.s-hang') : near).getBoundingClientRect();
      const slide = end ? 0 : (o - 1) * 70;
      scene.frame(dt, {
        p: end ? 0 : p,
        // You left a blocky city; you come back to the real one.
        real: end ? 0.15 + 0.85 * clamp((vh * 0.95 - e.top) / (vh * 0.8)) : undefined,
        rect: { left: box.left - slide, top: box.top - lift, width: box.width, height: box.height },
        speed,
      });
    };

    const begin = async () => {
      try {
        const [{ default: create }] = await Promise.all([
          import('../../site/scene'),
          within(document.fonts?.load?.('800 60px Tektur') || Promise.resolve(), 2500).catch(() => {}),
        ]);
        if (dead) return;
        const made = create(canvas);
        await within(made.ready, 4000).catch(() => {});
        if (dead) { made.dispose(); return; }
        scene = made;
        sceneRef.current = scene;
        scene.setLabel(label.current);
        if (label.current.color) scene.setColor(label.current.color);
        canvas.addEventListener('webglcontextlost', fail, { signal: stop.signal });
        window.addEventListener('resize', () => scene?.resize(), on);
        window.addEventListener('pointermove', (ev) => {
          if (ev.pointerType === 'mouse') scene?.point((ev.clientX / window.innerWidth) * 2 - 1, 1 - (ev.clientY / window.innerHeight) * 2);
        }, on);
        raf = requestAnimationFrame(tick);
        setMode('gl');
      } catch (err) {
        console.warn('3D layer not available:', err?.message);
        if (!dead) fail();
      }
    };
    // After the first paint, so it never competes with the headline.
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 200));
    const id = idle(begin, { timeout: 1200 });

    return () => {
      dead = true;
      (window.cancelIdleCallback || clearTimeout)(id);
      cancelAnimationFrame(raf);
      stop.abort();
      scene?.dispose();
      sceneRef.current = null;
    };
    // Only a switch of the motion setting rebuilds the layer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calm && !motionForced()]);

  // A new game spins the cartridge and changes its label behind its back.
  const url = game.header || game.cover;
  useEffect(() => {
    let alive = true;
    loadArt(url).then((art) => {
      if (!alive) return;
      const first = label.current.url === null;
      const apply = () => {
        label.current = { ...label.current, art, url, color: vivid(game.accent) };
        sceneRef.current?.setLabel(label.current);
        sceneRef.current?.setColor(game.accent);
      };
      if (!first && label.current.url !== url && sceneRef.current) sceneRef.current.flip(apply);
      else apply();
    });
    return () => { alive = false; };
  }, [url, game.accent]);

  useEffect(() => {
    const t = setTimeout(() => {
      label.current = { ...label.current, line };
      sceneRef.current?.setLabel(label.current);
    }, 120);
    return () => clearTimeout(t);
  }, [line]);

  return { mode, sceneRef };
}
