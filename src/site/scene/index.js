// Draws the landing's 3D layer. One fixed canvas behind the page: the level
// (world.js), then the cartridge over it, pinned to an ordinary page element
// so the layout stays in CSS. Loaded lazily; the page is complete without it.

import { DirectionalLight, HemisphereLight, PCFSoftShadowMap, PerspectiveCamera, Scene, SRGBColorSpace, WebGLRenderer } from 'three';
import { buildWorld } from './world.js';
import { buildCartridge } from './cartridge.js';

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const ease = (t) => t * t * (3 - 2 * t);
const FOV = 26;

export default function createScene(canvas) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.autoClear = false;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFSoftShadowMap;

  const world = buildWorld();
  const cart = buildCartridge();
  const over = new Scene();
  const lens = new PerspectiveCamera(FOV, 1, 10, 20000);
  const key = new DirectionalLight('#fff6e0', 2.4);
  key.position.set(-0.5, 0.9, 1.1);
  over.add(cart.group, key, new HemisphereLight('#ffffff', '#9db2ea', 1.9));

  let w = 0;
  let h = 0;
  let ratio = Math.min(window.devicePixelRatio || 1, window.innerWidth < 768 ? 1.75 : 2);
  let time = 0;
  // The cartridge's own motion: a spring that settles facing you, pushed by
  // a drag, the pointer and the scroll.
  const spin = { y: -0.5, vy: 0, x: 0.06, vx: 0, turns: 0 };
  let held = null;
  const pointer = { x: 0, y: 0 };
  let swap = null;

  function resize() {
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    renderer.setPixelRatio(ratio);
    renderer.setSize(w, h, false);
    lens.aspect = w / h;
    lens.position.z = h / 2 / Math.tan((FOV * Math.PI) / 360);
    lens.updateProjectionMatrix();
  }
  resize();

  // If the device can't keep up, draw fewer pixels, then drop the shadows.
  let slow = 0;
  let seen = 0;
  function pace(dt) {
    if (++seen < 30) return;
    slow = slow * 0.95 + (dt > 0.026 ? 0.05 : 0);
    if (slow < 0.5) return;
    slow = 0;
    seen = 0;
    if (ratio > 1) { ratio = Math.max(1, ratio - 0.5); resize(); } else if (renderer.shadowMap.enabled) {
      renderer.shadowMap.enabled = false;
      world.scene.traverse((o) => { for (const m of [o.material].flat()) if (m) m.needsUpdate = true; });
    }
  }

  /**
   * One frame. p: progress of the walk, 0 to 1. rect: where the cartridge
   * belongs, in viewport pixels. speed: scroll speed, in screens a second.
   */
  function frame(dt, { p, rect, speed = 0, showCart = true }) {
    time += dt;
    pace(dt);
    renderer.clear();
    world.update(p, time, { aspect: w / h, wide: w >= 820 });
    renderer.render(world.scene, world.camera);

    const dive = ease(clamp((p - 0.03) / 0.085));
    if (!showCart || !rect || dive >= 1) return;

    const restY = -0.42 + spin.turns * Math.PI * 2 + Math.sin(time * 0.7) * 0.1 + pointer.x * 0.22;
    const restX = 0.07 - pointer.y * 0.12 + Math.cos(time * 0.9) * 0.03;
    if (held) {
      spin.vy += (held.y - spin.y) * 60 * dt;
      spin.vx += (held.x - spin.x) * 60 * dt;
    } else {
      spin.vy += (restY - spin.y) * 26 * dt + speed * 1.6 * dt;
      spin.vx += (restX - spin.x) * 30 * dt - speed * 1.1 * dt;
    }
    const drag = Math.exp(-dt * (held ? 11 : 4.2));
    spin.vy *= drag;
    spin.vx *= drag;
    spin.y += spin.vy * dt;
    spin.x += spin.vx * dt;
    if (swap && spin.y > swap.at) { swap.run(); swap = null; }

    const g = cart.group;
    const cx = rect.left + rect.width / 2 - w / 2;
    const cy = h / 2 - (rect.top + rect.height / 2);
    // On scroll it tips back and drops into the sea, where the level rises.
    const landX = w >= 820 ? w * 0.14 : 0;
    const landY = -h * 0.16;
    g.position.set(cx + (landX - cx) * dive, cy + (landY - cy) * dive + Math.sin(dive * Math.PI) * h * 0.1 + Math.sin(time * 1.1) * 5, 0);
    g.scale.setScalar(rect.width * (1 - dive * 0.94));
    g.rotation.set(spin.x - dive * 1.1, spin.y + dive * 5, -0.05);
    renderer.clearDepth();
    renderer.render(over, lens);
  }

  return {
    frame,
    resize,
    setLabel: cart.setLabel,
    setColor: cart.setColor,
    /** Spin once; `run` changes the label while its back is turned. */
    flip(run) {
      swap?.run();
      spin.turns += 1;
      spin.vy += 5;
      swap = { at: spin.y + Math.PI * 1.1, run };
    },
    /** Drag offset in pixels, or null to let go. */
    hold(d) {
      if (!d) { held = null; return; }
      held = { y: -0.42 + spin.turns * Math.PI * 2 + d.x * 0.012, x: 0.07 + clamp(d.y * 0.006, -0.7, 0.7) };
    },
    point(x, y) { pointer.x = x; pointer.y = y; },
    dispose() {
      world.dispose();
      cart.dispose();
      renderer.dispose();
    },
  };
}
