// Draws the landing's 3D layer. One fixed canvas behind the page: the level
// (world.js) with the cartridge over it, or the controller (gamepad.js) in
// "Also in your bag". The last two are pinned to ordinary page elements, so
// the layout stays in CSS. Loaded lazily; the page is complete without it.
//
// The glow is a real bloom. Only lights are brighter than 1, so only they
// spread, and text and artwork stay sharp.
//
// Everything starts blocky and turns real as you scroll (real.js). Each of the
// three has its own dial: the level turns along the walk, the cartridge when
// you come back to it at the end, the controller as you read.

import { Color, DirectionalLight, HalfFloatType, HemisphereLight, PCFShadowMap, PerspectiveCamera, Scene, SRGBColorSpace, Vector2, WebGLRenderer, WebGLRenderTarget } from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { clamp, ease, makeEnvironment, makeNoise, mix, realAt } from './real.js';
import { LENS, makeMirror } from './street.js';
import { buildWorld, COLORS } from './world.js';
import { buildCartridge } from './cartridge.js';
import { buildGamepad } from './gamepad.js';

const FOV = 26;

/**
 * How much to spend on a frame, from the most to the least. Measured on a
 * laptop's built-in graphics: smoothing every edge in hardware costs more than
 * the glow, the rain, the shadows and the puddles put together, so that goes
 * first and the puddles go last.
 *   ratio    pixels drawn per page pixel
 *   samples  hardware edge smoothing; with none, the last pass does it (street.js)
 *   bloom    how coarse the glow is, 0 for none
 *   mirror   height of the puddles' picture, 0 for none
 *   every    how many frames that picture and the shadows last
 */
export const spend = (small, dpr) => [
  { ratio: Math.min(dpr, 2), samples: 4, bloom: 1, mirror: 640, every: 1, rain: true, shadows: true },
  { ratio: Math.min(dpr, small ? 1.5 : 1.25), samples: 0, bloom: 2, mirror: small ? 320 : 512, every: 2, rain: true, shadows: true },
  { ratio: Math.min(dpr, small ? 1.2 : 1), samples: 0, bloom: 2, mirror: 320, every: 2, rain: true, shadows: true },
  { ratio: Math.min(dpr, small ? 1 : 0.85), samples: 0, bloom: 3, mirror: 256, every: 3, rain: false, shadows: false },
  { ratio: Math.min(dpr, small ? 0.9 : 0.75), samples: 0, bloom: 0, mirror: 0, every: 1, rain: false, shadows: false },
];

/** Phones and built-in graphics start a step down, so they never have to stumble first. */
function startAt(gl, small) {
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '');
  return small || /intel|uhd|iris|adreno|mali|powervr|vega|radeon\(tm\) graphics/i.test(name) ? 1 : 0;
}

export default function createScene(canvas) {
  const born = performance.now(); // temporary
  if (globalThis.location?.search?.includes('cold')) { const P = WebGL2RenderingContext.prototype; const f = P.shaderSource; const salt = Math.random(); P.shaderSource = function (x, t) { return f.call(this, x, `${t}\n// ${salt}`); }; }
  const renderer = new WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.autoClear = false;

  renderer.shadowMap.enabled = true;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.type = PCFShadowMap;

  const small = window.innerWidth < 768;
  const noise = makeNoise();
  const world = buildWorld({ noise });
  const cart = buildCartridge({ noise });
  const pad = buildGamepad({ noise });
  const env = makeEnvironment(renderer, COLORS);
  const steps = spend(small, window.devicePixelRatio || 1);
  let step = startAt(renderer.getContext(), small);
  const q = { ...steps[step] };
  const mirror = makeMirror(world.street, q.mirror || 320);
  let wet = 1; // how much the street reflects
  let dry = 1;
  let turn = 0;
  world.scene.environment = env.texture;
  const over = new Scene();
  const lens = new PerspectiveCamera(FOV, 1, 10, 20000);
  const key = new DirectionalLight('#dfe6ff', 2.2);
  key.position.set(-0.4, 0.9, 1.2);
  const cool = new DirectionalLight(COLORS.cyan, 3);
  cool.position.set(-1.4, 0.2, -0.3);
  const warm = new DirectionalLight(COLORS.pink, 3.4);
  warm.position.set(1.4, -0.1, -0.2);
  const air = new HemisphereLight('#a79bff', '#170f4a', 1.3);
  over.environment = env.texture;
  over.add(cart.group, pad.group, key, cool, warm, air);
  /** The light on the cartridge and the controller: flat and even, then a studio's. */
  const studio = (real, hush = 0) => {
    over.environmentIntensity = real * 1.05 * (1 - hush * 0.7);
    air.intensity = mix(1.3, 0.25, real);
    key.intensity = mix(2.2, 1.7, real);
    cool.intensity = mix(3, 3.6, real) * (1 - hush * 0.75);
    warm.intensity = mix(3.4, 4, real) * (1 - hush * 0.95);
  };

  const composer = new EffectComposer(renderer, new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples: q.samples }));
  const worldPass = new RenderPass(world.scene, world.camera);
  const overPass = new RenderPass(over, lens);
  const bloom = new UnrealBloomPass(new Vector2(1, 1), 0.46, 0.5, 1);
  const camera = new ShaderPass(LENS);
  for (const pass of [worldPass, overPass, bloom, camera]) composer.addPass(pass);
  const night = new Color(COLORS.void);

  let w = 0;
  let h = 0;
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
    renderer.setPixelRatio(q.ratio);
    renderer.setSize(w, h, false);
    composer.setPixelRatio(q.ratio);
    composer.setSize(w, h);
    if (q.bloom) bloom.setSize(w * q.ratio / q.bloom, h * q.ratio / q.bloom);
    lens.aspect = w / h;
    lens.position.z = h / 2 / Math.tan((FOV * Math.PI) / 360);
    lens.updateProjectionMatrix();
    camera.uniforms.uTexel.value.set(1 / (w * q.ratio), 1 / (h * q.ratio));
  }
  set(q);

  // If the device can't keep up, take a step down. It still turns real.
  let slow = 0;
  let wait = 1.5; // seconds to settle in, at the start and after each step
  function pace(dt) {
    if (step === steps.length - 1 || dt > 0.09) return; // a hitch is not a pace
    wait -= dt;
    if (wait > 0) return;
    slow = slow * 0.96 + (dt > 0.027 ? 0.04 : 0);
    if (slow < 0.6) return;
    slow = 0;
    wait = 1;
    set(steps[++step]);
  }
  function set(next) {
    const was = q.samples;
    Object.assign(q, next);
    wet = q.mirror ? 1 : 0;
    if (q.mirror) mirror.resize(q.mirror);
    bloom.enabled = !!q.bloom;
    world.weather(q.rain, q.shadows);
    camera.uniforms.uSoft.value = q.samples ? 0 : 1;
    if (q.samples !== was) for (const t of [composer.renderTarget1, composer.renderTarget2]) { t.samples = q.samples; t.dispose(); }
    resize();
  }

  /** Draw the level, the things in front of it, or both. */
  function draw(back, front, real) {
    over.background = back ? null : night;
    camera.uniforms.uReal.value = real;
    bloom.strength = mix(0.46, 0.2, real); // a lens flares less than a screen glows
    camera.uniforms.uTime.value = time % 10;
    dry += (wet - dry) * 0.06; // fades out, never snaps
    const shine = dry < 0.02 ? 0 : dry;
    world.street.material.uniforms.uMirrorOn.value = shine;
    // The puddles can skip a frame and still keep their place: each picture
    // comes with where it was taken from.
    turn++;
    renderer.shadowMap.needsUpdate = turn === 1 || (q.shadows && turn % q.every === q.every - 1);
    if (back && shine && real > 0.02 && turn % q.every === 0) mirror.draw(renderer, world.scene, world.camera);
    worldPass.enabled = back;
    overPass.enabled = front;
    overPass.clear = !back;
    overPass.clearDepth = back;
    composer.render();
  }

  /**
   * One frame. p: progress of the walk, 0 to 1. rect: where the cartridge
   * belongs, in viewport pixels. real: how real it all looks, 0 to 1, if not
   * what belongs to p. speed: scroll speed, in screens a second.
   * kit: { rect, at, open } draws the controller instead (see gamepad.js).
   */
  function frame(dt, { p, rect, speed = 0, kit = null, real }) {
    if (window.__gg.off) return;
    time += dt;
    if (!window.__gg.hold) pace(dt);
    pad.group.visible = !!kit;
    cart.group.visible = !kit;
    if (kit) {
      const { rect: r, at, open } = kit;
      const hush = pad.pose(at, open, time);
      studio(pad.real(), hush);
      pad.group.rotation.y += pointer.x * 0.18 + speed * 0.12;
      pad.group.rotation.x -= pointer.y * 0.1;
      pad.group.position.set(r.left + r.width / 2 - w / 2, h / 2 - (r.top + r.height / 2) + Math.sin(time * 0.9) * 6, 0);
      pad.group.scale.setScalar(Math.min(r.width / 2.9, r.height / 2));
      draw(false, true, pad.real());
      return;
    }
    const r = real ?? realAt(p);
    cart.real(r);
    studio(r);
    world.update(p, time, { aspect: w / h, wide: w >= 820, speed, real: r });

    const dive = ease(clamp((p - 0.03) / 0.085));
    if (!rect || dive >= 1) { draw(true, false, r); return; }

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
    draw(true, true, r);
  }

  // Build every shader now, so nothing stutters the first time it comes into view.
  renderer.setRenderTarget(composer.renderTarget1);
  const ready = Promise.all([renderer.compileAsync(world.scene, world.camera), renderer.compileAsync(over, lens)]);
  renderer.setRenderTarget(null);

  window.__gg = { get step() { return step; }, steps, q, set, world, over, composer, mirror, renderer, bloom, off: false, bench(o, n = 24) { const gl = renderer.getContext(); const px = new Uint8Array(4); const go = () => { this.off = false; frame(0.001, o); this.off = true; gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }; for (let i = 0; i < 4; i++) go(); const t = performance.now(); for (let i = 0; i < n; i++) go(); return +((performance.now() - t) / n).toFixed(2); } };
  ready.then(() => { window.__gg.readyAt = performance.now() - born; });
  const first = [];
  const real0 = composer.render.bind(composer);
  composer.render = () => { const t = performance.now(); if (!first.length) first.push(['start', Math.round(t - born)]); real0(); const d = performance.now() - t; if (d > 40 && first.length < 40) first.push([Math.round(t - born), Math.round(d)]); };
  window.__gg.first = first;
  return {
    ready,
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
      mirror.dispose();
      env.dispose();
      noise.dispose();
      bloom.dispose();
      camera.dispose();
      composer.dispose();
      renderer.dispose();
    },
  };
}
