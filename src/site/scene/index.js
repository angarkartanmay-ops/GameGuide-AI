// Draws the landing's 3D layer. One fixed canvas behind the page: the level
// (world.js) with the cartridge over it, or the controller (gamepad.js) in
// "Also in your bag". The last two are pinned to ordinary page elements, so
// the layout stays in CSS. Loaded lazily; the page is complete without it.
//
// The glow is a real bloom. Only lights are brighter than 1, so only they
// spread, and text and artwork stay sharp.

import { Color, DirectionalLight, HalfFloatType, HemisphereLight, PerspectiveCamera, Scene, SRGBColorSpace, Vector2, WebGLRenderer, WebGLRenderTarget } from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { buildWorld, COLORS } from './world.js';
import { buildCartridge } from './cartridge.js';
import { buildGamepad } from './gamepad.js';

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const ease = (t) => t * t * (3 - 2 * t);
const FOV = 26;

export default function createScene(canvas) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.autoClear = false;

  const world = buildWorld();
  const cart = buildCartridge();
  const pad = buildGamepad();
  const over = new Scene();
  const lens = new PerspectiveCamera(FOV, 1, 10, 20000);
  const key = new DirectionalLight('#dfe6ff', 2.2);
  key.position.set(-0.4, 0.9, 1.2);
  const cool = new DirectionalLight(COLORS.cyan, 3);
  cool.position.set(-1.4, 0.2, -0.3);
  const warm = new DirectionalLight(COLORS.pink, 3.4);
  warm.position.set(1.4, -0.1, -0.2);
  over.add(cart.group, pad.group, key, cool, warm, new HemisphereLight('#a79bff', '#170f4a', 1.3));

  const composer = new EffectComposer(renderer, new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples: 4 }));
  const worldPass = new RenderPass(world.scene, world.camera);
  const overPass = new RenderPass(over, lens);
  const bloom = new UnrealBloomPass(new Vector2(1, 1), 0.46, 0.5, 1);
  for (const pass of [worldPass, overPass, bloom, new OutputPass()]) composer.addPass(pass);
  let glow = true;
  const night = new Color(COLORS.void);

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
    composer.setPixelRatio(ratio);
    composer.setSize(w, h);
    lens.aspect = w / h;
    lens.position.z = h / 2 / Math.tan((FOV * Math.PI) / 360);
    lens.updateProjectionMatrix();
  }
  resize();

  // If the device can't keep up, draw fewer pixels, then do without the glow.
  let slow = 0;
  let seen = 0;
  function pace(dt) {
    if (++seen < 30) return;
    slow = slow * 0.95 + (dt > 0.026 ? 0.05 : 0);
    if (slow < 0.5) return;
    slow = 0;
    seen = 0;
    if (ratio > 1) { ratio = Math.max(1, ratio - 0.5); resize(); } else glow = false;
  }

  /** Draw the level, the things in front of it, or both. */
  function draw(back, front) {
    over.background = back ? null : night;
    if (glow) {
      worldPass.enabled = back;
      overPass.enabled = front;
      overPass.clear = !back;
      overPass.clearDepth = back;
      composer.render();
      return;
    }
    renderer.clear();
    if (back) renderer.render(world.scene, world.camera);
    if (!front) return;
    renderer.clearDepth();
    renderer.render(over, lens);
  }

  /**
   * One frame. p: progress of the walk, 0 to 1. rect: where the cartridge
   * belongs, in viewport pixels. speed: scroll speed, in screens a second.
   * kit: { rect, at, open } draws the controller instead (see gamepad.js).
   */
  function frame(dt, { p, rect, speed = 0, kit = null }) {
    time += dt;
    pace(dt);
    pad.group.visible = !!kit;
    cart.group.visible = !kit;
    if (kit) {
      const { rect: r, at, open } = kit;
      const hush = pad.pose(at, open, time);
      cool.intensity = 3 * (1 - hush * 0.75);
      warm.intensity = 3.4 * (1 - hush * 0.95);
      pad.group.rotation.y += pointer.x * 0.18 + speed * 0.12;
      pad.group.rotation.x -= pointer.y * 0.1;
      pad.group.position.set(r.left + r.width / 2 - w / 2, h / 2 - (r.top + r.height / 2) + Math.sin(time * 0.9) * 6, 0);
      pad.group.scale.setScalar(Math.min(r.width / 2.9, r.height / 2));
      draw(false, true);
      return;
    }
    cool.intensity = 3;
    warm.intensity = 3.4;
    world.update(p, time, { aspect: w / h, wide: w >= 820, speed });

    const dive = ease(clamp((p - 0.03) / 0.085));
    if (!rect || dive >= 1) { draw(true, false); return; }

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
    // On scroll it tips back and plugs into the grid, where the level rises.
    const landX = w >= 820 ? w * 0.14 : 0;
    const landY = -h * 0.16;
    g.position.set(cx + (landX - cx) * dive, cy + (landY - cy) * dive + Math.sin(dive * Math.PI) * h * 0.1 + Math.sin(time * 1.1) * 5, 0);
    g.scale.setScalar(rect.width * (1 - dive * 0.94));
    g.rotation.set(spin.x - dive * 1.1, spin.y + dive * 5, -0.05);
    draw(true, true);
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
      pad.dispose();
      bloom.dispose();
      composer.dispose();
      renderer.dispose();
    },
  };
}
