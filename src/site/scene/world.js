// The level the landing page walks you through: a chain of dark slabs with lit
// edges, hanging over a data grid at night, laid out as the GameGuide mark. You
// only see that at the end, from above, when the yellow diamond you followed
// lands in its place and the whole path powers on.
//
// Each neon has one job. Cyan is the way you have come, yellow is you and what
// is yours, pink is what stays covered. Violet has not been reached yet.
//
// This file builds the three.js objects and poses them for a scroll position.
// It owns no renderer, canvas or listeners, so it can be built and checked
// without a browser (tests/site.test.mjs). scene/index.js draws it.
//
// It starts blocky and ends real: see real.js for how each surface and shape
// turns, and street.js for the ground.

import {
  AdditiveBlending, BackSide, BoxGeometry, BufferGeometry, CanvasTexture, Color, CylinderGeometry, DirectionalLight,
  DoubleSide, Float32BufferAttribute, Group, HemisphereLight, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, Object3D,
  MeshDepthMaterial, PerspectiveCamera, PlaneGeometry, PointLight, RepeatWrapping, Scene, ShaderMaterial, SphereGeometry, SRGBColorSpace,
  TorusGeometry, Vector3, Vector4,
} from 'three';
import { block, circle, clamp, corners, crowd, ease, glow, join, makeDial, mix, plate, realAt, solid, turned } from './real.js';
import { GLOW, makeRain, streetMaterial } from './street.js';
import { G_PATH, G_STROKE, DIAMOND } from '../brandMark.js';

export const COLORS = {
  void: '#08071a', deep: '#0d0b29', slab: '#1a1648', side: '#0e0b2c', text: '#eef0ff',
  cyan: '#22e6ff', pink: '#ff2f92', gem: '#ffe81f', violet: '#6b4dff',
};

const UNIT = 20; // mark units (the 512 grid) per world unit
const TILE = 27; // target tile length, in mark units
/** Where the grid meets the sky on the first screen; --horizon in site.css is the same. */
export const HORIZON = 0.68;
const spring = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - Math.cos(t * Math.PI * 2.2) * Math.exp(-4.4 * t) * (1 - t));

/** Many thin bars in one draw call. list: [x, y, z, width, height, depth]. */
export function bars(list, material) {
  const m = new InstancedMesh(new BoxGeometry(1, 1, 1), material, list.length);
  const o = new Object3D();
  list.forEach(([x, y, z, w, h, d], i) => {
    o.position.set(x, y, z);
    o.scale.set(w, h, d);
    o.updateMatrix();
    m.setMatrixAt(i, o.matrix);
  });
  m.frustumCulled = false;
  return m;
}

/** The twelve edges of a box, as bars. */
export function edges(w, h, d, t, material) {
  const list = [];
  for (const a of [-1, 1]) for (const b of [-1, 1]) {
    list.push([0, (a * h) / 2, (b * d) / 2, w + t, t, t], [(a * w) / 2, 0, (b * d) / 2, t, h + t, t], [(a * w) / 2, (b * h) / 2, 0, t, t, d + t]);
  }
  return bars(list, material);
}

// ─── The path, from the brand mark ─────────────────────────────────────────

const points = [...G_PATH.matchAll(/(-?\d+) (-?\d+)/g)].map(m => [+m[1], +m[2]]);

/** Cut the mark's stroke into tiles: each a quad of [x, z] world corners. */
export function buildTiles() {
  const at = [];
  for (let i = 0; i < points.length - 1; i++) {
    const [ax, ay] = points[i];
    const [bx, by] = points[i + 1];
    const len = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.round(len / TILE));
    for (let k = 0; k < n; k++) at.push({ x: mix(ax, bx, k / n), y: mix(ay, by, k / n), seg: i, corner: k === 0 && i > 0 });
  }
  const end = points[points.length - 1];
  at.push({ x: end[0], y: end[1], seg: points.length - 2, corner: false });

  const normal = (seg) => {
    const [ax, ay] = points[seg];
    const [bx, by] = points[seg + 1];
    const l = Math.hypot(bx - ax, by - ay);
    return [-(by - ay) / l, (bx - ax) / l];
  };
  const half = G_STROKE / 2;
  const edges = at.map((p) => {
    let [nx, ny] = normal(p.seg);
    if (p.corner) { // mitre: the two strokes meet on their bisector
      const [mx, my] = normal(p.seg - 1);
      const k = 1 + nx * mx + ny * my;
      [nx, ny] = [(nx + mx) / k, (ny + my) / k];
    }
    return [[p.x + nx * half, p.y + ny * half], [p.x - nx * half, p.y - ny * half]];
  });
  const world = ([x, y]) => [(x - 256) / UNIT, (y - 256) / UNIT];
  return edges.slice(1).map((e, i) => {
    const quad = [edges[i][0], e[0], e[1], edges[i][1]].map(world);
    const cx = quad.reduce((s, q) => s + q[0], 0) / 4;
    const cz = quad.reduce((s, q) => s + q[1], 0) / 4;
    const dir = [(at[i + 1].x - at[i].x), (at[i + 1].y - at[i].y)];
    return { quad, cx, cz, angle: Math.atan2(dir[1], dir[0]), y: 0.3 + 0.32 * (Math.sin(i * 1.9) * 0.5 + 0.5) };
  });
}

/** A tile's outline, seen from above, for plate(): its corners around its own middle. */
function outline({ quad, cx, cz }) {
  // One tile on the last turn has all but lost a side; drop it.
  const q = quad.map(([x, z]) => [x - cx, cz - z]).filter(([x, y], i, all) => { const [u, v] = all[(i + 1) % all.length]; return Math.hypot(u - x, v - y) > 0.2; });
  const area = q.reduce((s, [x, y], i) => { const [u, v] = q[(i + 1) % q.length]; return s + x * v - u * y; }, 0);
  return area > 0 ? q : q.reverse();
}

const FLAT = -Math.PI / 2;
/** The slab: a plain prism that turns into cast stone with worn edges. */
const slabOf = (t) => turned(plate(corners(outline(t), 0.1, 4), [
  [[0.07, 0], [0.07, 0], [0.07, 0], [0.07, 0], [0.07, -0.62], [0.07, -0.62]],
  [[0.16, 0], [0.09, -0.012], [0.06, -0.05], [0.05, -0.1], [0.07, -0.54], [0.14, -0.62]],
]), FLAT);
/** Its lit edge: a flat line that turns into a glass tube. */
const rimOf = (t) => turned(plate(corners(outline(t), 0.1, 4), [
  [[0.08, 0.012], [0.11, 0.012], [0.14, 0.012], [0.17, 0.012], [0.2, 0.012]],
  [[0.115, -0.01], [0.125, 0.026], [0.15, 0.042], [0.175, 0.026], [0.185, -0.01]],
], { open: true }), FLAT);
/** The cover over a tile you have not earned yet. */
const lidOf = (t) => {
  const g = turned(plate(corners(outline(t), 0.08, 3), [
    [[0.05, 0.14], [0.05, 0.14], [0.05, 0.02]],
    [[0.1, 0.14], [0.06, 0.11], [0.05, 0.02]],
  ]), FLAT);
  const p = g.attributes.position;
  const uv = [];
  for (let i = 0; i < p.count; i++) uv.push((p.getX(i) + t.cx) * 0.55, (p.getZ(i) + t.cz) * 0.55);
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  return g;
};

/** The mark's diamond, centred on the origin: a rounded block that turns into a cut stone. */
export function diamondGeometry(depth, r = 0.25) {
  const s = (DIAMOND.size / UNIT / 2 + 0.12) * Math.SQRT2;
  const h = depth / 2 + 0.12;
  return plate(
    corners([[0, -s], [s, 0], [0, s], [-s, 0]], r, 3),
    [
      [[0.12, h], [0.04, h - 0.05], [0, h - 0.12], [0, -h + 0.12], [0.04, -h + 0.05], [0.12, -h]],
      [[0.72, h * 1.12], [0.3, h * 0.86], [0, h * 0.14], [0, -h * 0.14], [0.3, -h * 0.86], [0.72, -h * 1.12]],
    ],
    { crease: 0.2 },
  );
}

// ─── Textures drawn by hand ────────────────────────────────────────────────

const canvas = (w, h) => {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
};

function texture(c) {
  if (!c) return null;
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
}

/** The hatched bar the chat draws over a spoiler, as a tiling texture. */
function hatch() {
  const c = canvas(128, 128);
  if (!c) return null;
  const g = c.getContext('2d');
  g.fillStyle = '#2a0730';
  g.fillRect(0, 0, 128, 128);
  g.strokeStyle = COLORS.pink;
  g.lineWidth = 15;
  for (let i = -128; i < 256; i += 64) {
    g.beginPath();
    g.moveTo(i - 20, 148);
    g.lineTo(i + 148, -20);
    g.stroke();
  }
  const t = texture(c);
  t.wrapS = t.wrapT = RepeatWrapping;
  return t;
}

/** One screen of something it read: a lit masthead, then lines of text. */
function page(color, title) {
  const c = canvas(256, 340);
  if (!c) return null;
  const g = c.getContext('2d');
  g.fillStyle = '#0d0b2c';
  g.fillRect(0, 0, 256, 340);
  g.fillStyle = color;
  g.fillRect(0, 0, 256, 84);
  g.fillStyle = COLORS.void;
  g.font = '800 40px Tektur, sans-serif';
  g.fillText(title, 20, 57);
  [200, 216, 176, 210, 120, 204, 188].forEach((w, i) => {
    g.fillStyle = i === 3 ? color : '#5d55b8';
    g.fillRect(20, 112 + i * 30, w, 11);
  });
  return texture(c);
}

/** Office windows, mostly dark. */
function windows(rand) {
  const c = canvas(128, 256);
  if (!c) return null;
  const g = c.getContext('2d');
  g.fillStyle = '#0b0926';
  g.fillRect(0, 0, 128, 256);
  for (let y = 6; y < 256; y += 16) for (let x = 6; x < 128; x += 16) {
    const r = rand();
    if (r > 0.42) continue;
    g.fillStyle = r < 0.03 ? COLORS.gem : r < 0.07 ? COLORS.pink : r < 0.14 ? COLORS.cyan : r < 0.25 ? '#4a3fae' : '#231d63';
    g.fillRect(x, y, 7, 5);
  }
  const t = texture(c);
  t.wrapS = t.wrapT = RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

/** The skyline: every tower in one mesh, windows at the same size on all of them. */
function cityGeometry(rand) {
  const pos = [];
  const uv = [];
  const low = [];
  let base = null; // where a part hides until the city turns real
  const quad = (a, b, c, d, w, h) => {
    pos.push(...a, ...b, ...c, ...a, ...c, ...d);
    for (const v of [a, b, c, a, c, d]) low.push(base ?? v[1]);
    const [u, v] = [Math.round(w * 0.6) / 8, Math.round(h * 0.7) / 16];
    uv.push(0, 0, u, 0, u, v, 0, 0, u, v, 0, v);
  };
  for (let i = 0; i < 170; i++) {
    const a = rand() * Math.PI * 2;
    const r = 84 + rand() * 150;
    const x = Math.cos(a) * r;
    const z = Math.sin(a) * r;
    const w = 5 + rand() * 9;
    const d = 5 + rand() * 9;
    // Low behind the headline, taller to the right of it.
    const ahead = z < -40 && x < 26 ? 0.42 : 1;
    const h = (9 + rand() ** 2 * 44) * ahead;
    const box = (W, D, y, H) => {
      const [l, e, n, f] = [x - W / 2, x + W / 2, z + D / 2, z - D / 2];
      const t = y + H;
      quad([l, y, n], [e, y, n], [e, t, n], [l, t, n], W, H);
      quad([e, y, f], [l, y, f], [l, t, f], [e, t, f], W, H);
      quad([e, y, n], [e, y, f], [e, t, f], [e, t, n], D, H);
      quad([l, y, f], [l, y, n], [l, t, n], [l, t, f], D, H);
    };
    base = null;
    box(w, d, 0, h);
    base = h - 0.1; // setbacks and a mast
    const k = 0.55 + (i % 4) * 0.09;
    box(w * k, d * k, h, h * (0.16 + (i % 5) * 0.09));
    if (i % 3 === 0) box(0.22, 0.22, h, h * 0.55 + 3);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.setAttribute('aLow', new Float32BufferAttribute(low, 1));
  g.computeVertexNormals();
  return g;
}

// ─── Sky and city ─────────────────────────────────────────────────────

/** Night sky with the city's glow along the bottom of it. */
const skyMaterial = (dial) => new ShaderMaterial({
  uniforms: { ...dial, uTime: { value: 0 } },
  side: BackSide,
  depthWrite: false,
  vertexShader: 'varying vec3 vDir; void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: /* glsl */`
    varying vec3 vDir; uniform float uReal; uniform float uTime; uniform sampler2D uNoise;${GLOW}
    void main() {
      vec3 d = normalize(vDir);
      vec3 c = dusk(max(0.0, d.y));
      if (uReal > 0.001 && d.y > 0.0) { // low cloud, lit from under by the city
        vec2 p = d.xz / (d.y + 0.16);
        float n = texture2D(uNoise, p * 0.05 + uTime * 0.0012).b * 0.65 + texture2D(uNoise, p * 0.17 - uTime * 0.002).b * 0.35;
        float cloud = smoothstep(0.42, 0.74, n) * smoothstep(0.02, 0.16, d.y);
        vec3 under = vec3(0.10, 0.02, 0.085) * exp(-d.y * 3.2) + vec3(0.012, 0.014, 0.05);
        c = mix(c, c * 0.55 + under * (0.35 + 0.9 * n), cloud * uReal);
      }
      gl_FragColor = vec4(c, 1.0);
      #include <colorspace_fragment>
    }`,
});

/** The skyline. Flat pictures of windows that turn into glass fronts with rooms behind them, in the haze. */
const towerMaterial = (dial, map) => new ShaderMaterial({
  uniforms: { ...dial, uMap: { value: map } },
  vertexShader: 'attribute float aLow; uniform float uReal; varying vec2 vUv; varying vec3 vAt; varying vec3 vN; void main() { vUv = uv; vAt = position; vAt.y = mix(aLow, position.y, uReal); vN = normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(vAt, 1.0); }',
  fragmentShader: /* glsl */`
    varying vec2 vUv; varying vec3 vAt; varying vec3 vN; uniform sampler2D uMap; uniform sampler2D uNoise; uniform float uReal;${GLOW}
    void main() {
      vec3 flat_ = texture2D(uMap, vUv).rgb;
      vec3 c = flat_;
      if (uReal > 0.001) {
        vec2 cell = vUv * vec2(32.0, 56.0);
        vec2 px = fwidth(cell);
        vec2 id = floor(cell);
        vec2 f = fract(cell);
        vec2 key = id + floor(vAt.xz * 0.02) * 17.0;
        vec4 r = textureLod(uNoise, (key + 0.5) / 256.0 * 7.0, 0.0);
        float blur = clamp(max(px.x, px.y) * 1.3, 0.0, 1.0);
        vec2 b = smoothstep(vec2(0.10, 0.16) - px, vec2(0.10, 0.16) + px, f) * smoothstep(vec2(0.10, 0.20) - px, vec2(0.10, 0.20) + px, 1.0 - f);
        float pane = mix(b.x * b.y, 0.5, blur);
        float office = step(0.62, textureLod(uNoise, vec2(id.y * 0.137, floor(vAt.x * 0.03) * 0.31) , 0.0).a);
        float on = step(0.86 - office * 0.3, r.a);
        vec3 tint = mix(vec3(1.0, 0.62, 0.28), vec3(0.62, 0.78, 1.0), step(0.55, r.r));
        tint = mix(tint, vec3(1.0, 0.12, 0.45), step(0.94, fract(r.a * 13.0)));
        float room = (0.35 + 0.65 * smoothstep(0.1, 0.85, f.y)) * (0.5 + 0.8 * textureLod(uNoise, cell * 0.21, 0.0).b);
        vec3 eye = normalize(vAt - cameraPosition);
        vec3 back = reflect(eye, normalize(vN));
        vec3 glass = dusk(max(back.y, 0.0)) * (0.35 + 0.9 * textureLod(uNoise, vAt.xy * 0.013 + vAt.z * 0.01, 1.0).b) * 0.5;
        vec3 wall = vec3(0.006, 0.0062, 0.014) * (0.6 + texture2D(uNoise, vAt.xy * 0.09 + vAt.z * 0.05).b);
        c = mix(wall, glass + tint * on * room * (0.16 + 0.9 * r.g * r.g), pane);
        float far = length(vAt - cameraPosition);
        c = mix(c, dusk(clamp(vAt.y / 150.0, 0.0, 1.0)) * 0.9, smoothstep(50.0, 330.0, far) * 0.72);
        c = mix(texture2D(uMap, vUv).rgb, c, uReal);
      }
      gl_FragColor = vec4(c, 1.0);
      #include <colorspace_fragment>
    }`,
});

/** A shaft of light standing on y = 0: bright at the foot, gone at the top. */
function shaft(radiusTop, radiusBottom, height, color, strength) {
  const geo = new CylinderGeometry(radiusTop, radiusBottom, height, 20, 1, true);
  geo.translate(0, height / 2, 0);
  return new Mesh(geo, new ShaderMaterial({
    transparent: true, depthWrite: false, side: DoubleSide, blending: AdditiveBlending,
    uniforms: { uColor: { value: new Color(color) }, uOn: { value: strength } },
    vertexShader: 'varying vec2 vUv; varying vec3 vN; varying vec3 vEye; void main() { vUv = uv; vN = normalMatrix * normal; vec4 v = modelViewMatrix * vec4(position, 1.0); vEye = -v.xyz; gl_Position = projectionMatrix * v; }',
    // Thick through the middle and thin at the sides, as light in damp air is.
    fragmentShader: 'varying vec2 vUv; varying vec3 vN; varying vec3 vEye; uniform vec3 uColor; uniform float uOn; void main() { float body = pow(abs(dot(normalize(vN), normalize(vEye))), 2.0); gl_FragColor = vec4(uColor * pow(clamp(1.0 - vUv.y, 0.0, 1.0), 1.8) * body * uOn * 1.5, 1.0); }',
  }));
}

// ─── The world ─────────────────────────────────────────────────────────────

const FLAG_AT = 10;
const GATE_AT = 15; // the spoiler curtain hangs after this tile
const CHEST_AT = 21;

// One row per stop. s: the tile the diamond stands on. lead: how many tiles
// ahead have surfaced. az/el/dist: where the camera is, around the diamond.
const KEYS = [
  { p: 0.00, s: 0, lead: -6, az: 0, el: 0, dist: 0, hero: 1 },
  { p: 0.045, s: 0, lead: -6, az: 0, el: 0, dist: 0, hero: 1 },
  { p: 0.15, s: 0.0, lead: 4, az: 38, el: 24, dist: 12.5 },
  { p: 0.20, s: 1, lead: 4, az: 34, el: 24, dist: 12 },
  { p: 0.29, s: 6, lead: 3, az: -12, el: 23, dist: 13, books: 1 },
  { p: 0.34, s: 6, lead: 3, az: -18, el: 24, dist: 12.6, books: 1 },
  { p: 0.43, s: FLAG_AT, lead: 2, az: -46, el: 27, dist: 12.5, flag: 1 },
  { p: 0.48, s: FLAG_AT, lead: 2, az: -52, el: 28, dist: 12, flag: 1 },
  { p: 0.57, s: 14, lead: 12, az: -34, el: 31, dist: 15.5, flag: 1, gate: 1, cover: 1 },
  { p: 0.63, s: 14, lead: 12, az: -28, el: 32, dist: 15, flag: 1, gate: 1, cover: 1 },
  { p: 0.66, s: 14.2, lead: 12, az: -22, el: 30, dist: 14, flag: 1, gate: 1, lift: 1, cover: 1 },
  { p: 0.76, s: CHEST_AT, lead: 9, az: 26, el: 30, dist: 13, gate: 1, lift: 1, cover: 1, chest: 1, flag: 1 },
  { p: 0.82, s: CHEST_AT, lead: 9, az: 32, el: 31, dist: 12.6, gate: 1, lift: 1, cover: 1, chest: 1, flag: 1 },
  { p: 0.93, s: 29, lead: 40, az: 0, el: 84, dist: 33, top: 1 },
  { p: 1.00, s: 29, lead: 40, az: 0, el: 88, dist: 33.5, top: 1 },
];
const FIELDS = ['s', 'lead', 'az', 'el', 'dist', 'hero', 'books', 'flag', 'gate', 'lift', 'cover', 'chest', 'top'];

/** Every pose value at scroll position p (0 to 1). */
export function poseAt(p) {
  const i = clamp(KEYS.findIndex(k => k.p > p), 1, KEYS.length - 1) || KEYS.length - 1;
  const last = p >= 1;
  const a = last ? KEYS[KEYS.length - 1] : KEYS[i - 1];
  const b = last ? a : KEYS[i];
  const t = last ? 0 : clamp((p - a.p) / (b.p - a.p));
  const out = {};
  for (const f of FIELDS) out[f] = mix(a[f] || 0, b[f] || 0, f === 's' ? t : ease(t));
  return out;
}

/** noise: the surface detail, if another scene has made it already. */
export function buildWorld({ noise } = {}) {
  const dial = makeDial(noise);
  const scene = new Scene();
  scene.background = new Color(COLORS.void);
  const camera = new PerspectiveCamera(34, 1, 0.5, 1200);
  const stuff = (color, extra) => solid(dial, color, { morph: true, ...extra });
  const tube = (color, power, extra) => glow(dial, color, power, { morph: true, ...extra });
  const bar = (color, power) => glow(dial, color, power);
  let seed = 7;
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const dummy = new Object3D();

  // Moonlight from the left, the city's pink from the right.
  const moon = new DirectionalLight('#7fb8ff', 1.5);
  moon.position.set(-9, 14, 8);
  const city = new DirectionalLight(COLORS.pink, 1.1);
  city.position.set(12, 5, -6);
  const air = new HemisphereLight('#8f86ff', '#1a1250', 1.5);
  moon.castShadow = true;
  moon.shadow.mapSize.set(1024, 1024);
  Object.assign(moon.shadow.camera, { left: -11, right: 11, top: 11, bottom: -11, near: 1, far: 50 });
  moon.shadow.bias = -0.0008;
  moon.shadow.normalBias = 0.03;
  moon.shadow.radius = 5;
  scene.add(moon, moon.target, city, air);

  const sky = new Mesh(new SphereGeometry(900, 24, 24), skyMaterial(dial));
  const floorMat = streetMaterial(dial);
  const floor = new Mesh(new PlaneGeometry(1600, 1600), floorMat);
  floor.rotation.x = -Math.PI / 2;
  const map = windows(rand);
  const towers = new Mesh(cityGeometry(rand), towerMaterial(dial, map));
  const rain = makeRain(700);
  // Nearest first: whatever stands on the street hides it, and the sky goes last.
  floor.renderOrder = 2;
  towers.renderOrder = 3;
  sky.renderOrder = 4;
  scene.add(sky, floor, towers, rain);

  // The mark's diamond as a sign on the skyline, behind the cartridge.
  const sign = new Group();
  const arm = (w, mat) => [0, 1, 2, 3].map((i) => {
    const m = new Mesh(new BoxGeometry(62, w, w), mat);
    const a = (i * Math.PI) / 2 + Math.PI / 4;
    m.position.set(Math.cos(a) * 31, Math.sin(a) * 31, 0);
    m.rotation.z = a + Math.PI / 2;
    return m;
  });
  const inner = new Group();
  inner.add(...arm(0.7, bar(COLORS.pink, 1.1)));
  inner.scale.setScalar(0.74);
  sign.add(...arm(1, bar(COLORS.pink, 1.9)), inner);
  sign.position.set(52, 22, -170);
  scene.add(sign);

  // Traffic on the grid lines.
  const cars = Array.from({ length: 84 }, (_, i) => ({
    line: (Math.round((rand() - 0.5) * 44)) * 2, from: rand() * 120, speed: 7 + rand() * 16, long: 1.2 + rand() * 3.4, turn: i % 2, back: rand() > 0.5,
  }));
  const traffic = [COLORS.cyan, COLORS.pink].map((color, side) => {
    const m = new InstancedMesh(new BoxGeometry(1, 1, 1), bar(color, 1.5), cars.length / 2);
    m.frustumCulled = false;
    m.userData.cars = cars.filter((_, i) => i % 4 < 2 === (side === 0));
    scene.add(m);
    return m;
  });

  const tiles = buildTiles();
  const hatchMap = hatch();
  const lidMat = stuff('#000000', { to: '#0a020c', emissive: hatchMap ? '#ffffff' : COLORS.pink, emissiveMap: hatchMap, rough: 0.25, coat: 1, scale: 0.7, bump: 0.12 });
  // The path is four meshes, whatever its length: slabs, edges, covers, posts.
  const N = tiles.length;
  const move = { uTile: { value: tiles.map(() => new Vector4(0, 0, 0, -3.4)) }, uStand: { value: 1 } };
  const glowing = { ...move, uTile: { value: tiles.map(() => new Vector4(0, 0, 0, -3.4)) } };
  const standing = { ...move, uStand: { value: 1 } };
  const covers = { ...move, uOpen: { value: new Float32Array(N) } };
  const path = (parts, material, moves, options, shadow = true) => {
    const m = new Mesh(join(parts), crowd(material, moves, N, options));
    m.frustumCulled = false;
    if (shadow) {
      m.castShadow = true;
      m.customDepthMaterial = crowd(new MeshDepthMaterial(), moves, N, { turn: options?.turn });
    }
    scene.add(m);
    return m;
  };
  path(tiles.map((t, i) => [slabOf(t), t.cx, t.cz, i]), stuff(COLORS.slab, {
    to: '#23242c', rough: 0.72, scale: 0.55, bump: 0.5, wear: 0.9, wet: 1, emissive: '#000000',
  }), move, { tone: true }).receiveShadow = true;
  path(tiles.map((t, i) => [rimOf(t), t.cx, t.cz, i]), tube('#ffffff', 1, { side: DoubleSide }), glowing, { tone: true }, false);
  const lids = path(tiles.map((t, i) => [lidOf(t), t.cx, t.cz, i]).slice(GATE_AT + 1), lidMat, covers, { turn: true });

  // Relay posts, standing on tiles and off the walking line.
  const postBody = stuff('#1d1850', { to: '#3b3e4a', rough: 0.42, metal: 0.9, scale: 1.4, bump: 0.14, wear: 0.7 });
  const postLight = tube(COLORS.violet, 1.9);
  // A turned part standing up: [inset from r, height] up its side, blocky and real.
  const post6 = (r, blocky, real) => turned(plate(circle(r, 6, 4), [blocky.toReversed(), real.toReversed()]), FLAT);
  const side = (i, k) => { // a point across the tile, k = -1 (left edge) to 1 (right)
    const t = tiles[i];
    return [Math.sin(t.angle) * -k * 1.5, Math.cos(t.angle) * k * 1.5];
  };
  const bodies = [];
  const lamps = [];
  [[1, -0.72, 1], [3, 0.7, 0.7], [4, -0.74, 1.35], [8, 0.72, 0.9], [12, -0.72, 1.2], [13, 0.74, 0.65], [18, 0.7, 1.15], [19, -0.74, 0.7], [24, -0.7, 1.3], [26, 0.74, 0.8]].forEach(([i, k, size]) => {
    const H = size * 1.5;
    const t = tiles[i];
    const [x, z] = side(i, k);
    const put = (list, g, y = 0) => { g.translate(0, y, 0); g.attributes.aAt.applyMatrix4(new Matrix4().makeTranslation(0, y, 0)); list.push([g, t.cx + x, t.cz + z, i]); };
    put(bodies, post6(0.22,
      [[0, 0], [0, 0], [0.01, H * 0.2], [0.02, H * 0.4], [0.04, H * 0.68], [0.04, H * 0.7], [0.06, H], [0.06, H]],
      [[0, 0], [0, 0.05], [0.06, 0.08], [0.08, 0.12], [0.1, H * 0.66], [0.11, H * 0.82], [0.1, H * 0.97], [0.13, H]]));
    put(lamps, post6(0.19, [[0, -0.035], [0, 0], [0, 0.035]], [[0.06, -0.06], [0.045, 0], [0.06, 0.06]]), size * 1.1);
    put(lamps, post6(0.16, [[0, -0.17], [0.05, -0.06], [0.1, 0.06], [0.159, 0.17]], [[0.06, -0.2], [0.05, -0.05], [0.075, 0.08], [0.159, 0.13]]), H + 0.22);
  });
  const posts = [path(bodies, postBody, standing), path(lamps, postLight, standing, {}, false)];

  // The three things it reads, projected beside the path.
  const caseMat = stuff('#131040', { to: '#2b2e38', rough: 0.34, metal: 0.95, scale: 1.2, bump: 0.08, wear: 0.5 });
  const books = [['Wiki', COLORS.cyan], ['Patch', COLORS.gem], ['Web', COLORS.pink]].map(([name, color], i) => {
    const art = page(color, name);
    const m = new Group();
    const screen = new Mesh(new PlaneGeometry(1.75, 2.3), solid(dial, '#000000', {
      to: '#020205', emissive: art ? '#ffffff' : '#0d0b2c', emissiveMap: art, rough: 0.16, coat: 1, bump: 0.02, scale: 0.4, wear: 0.4,
    }));
    const casing = new Mesh(block(1.84, 2.38, 0.07, 0.03, 0.07), caseMat);
    casing.position.z = -0.045;
    const light = bar(color, 1.5);
    const border = bars([[0, 1.17, 0, 1.86, 0.045, 0.045], [0, -1.17, 0, 1.86, 0.045, 0.045], [-0.91, 0, 0, 0.045, 2.38, 0.045], [0.91, 0, 0, 0.045, 2.38, 0.045]], light);
    const beam = shaft(0.95, 0.12, 1.5, color, 0.5);
    beam.position.y = -1.86;
    m.add(screen, casing, border, beam);
    m.userData.home = new Vector3(tiles[6].cx - 6 + i * 2.05, 1.9, tiles[6].cz - 0.6 - i * 0.9);
    scene.add(m);
    return m;
  });

  // Checkpoint flag, with a shaft of light so you can find it again.
  const flag = new Group();
  const pole = new Mesh(turned(plate(circle(0.05, 6, 3), [
    [[0, 3], [0, 3], [0, 0]], [[0.03, 3.06], [0.005, 3.02], [0, 0]],
  ]), FLAT), stuff('#dfe3ff', { to: '#b9bdc8', rough: 0.22, metal: 1, emissive: '#ffffff', emissiveIntensity: 0.5, bump: 0.05 }));
  pole.castShadow = true;
  const clothGeo = new PlaneGeometry(1.5, 1, 22, 10);
  clothGeo.translate(0.75, -0.5, 0);
  const weave = clothGeo.attributes.position;
  for (let i = 0; i < weave.count; i++) weave.setX(i, weave.getX(i) * (1 - 0.23 * (1 - Math.abs(weave.getY(i) * 2 + 1)))); // swallowtail
  const cloth = new Mesh(clothGeo, solid(dial, COLORS.gem, {
    to: '#e8c400', rough: 0.85, emissive: COLORS.gem, emissiveIntensity: 0.9, scale: 2.4, bump: 0.35, wear: 0.35, side: DoubleSide,
  }));
  cloth.castShadow = true;
  cloth.position.set(0.06, 2.95, 0);
  const beam = shaft(0.42, 0.3, 8, COLORS.gem, 0.13);
  flag.add(pole, cloth, beam);
  const [fx, fz] = [0, 1].map(n => side(FLAG_AT, -0.66)[n] + [tiles[FLAG_AT].cx, tiles[FLAG_AT].cz][n]);
  flag.position.set(fx, 0, fz);
  scene.add(flag);

  // The spoiler barrier: two pylons and a hatched field across the path.
  const gate = new Group();
  const gt = tiles[GATE_AT];
  gate.position.set(gt.cx, gt.y, gt.cz);
  gate.rotation.y = -gt.angle;
  const metal = stuff('#221b5c', { to: '#34363f', rough: 0.45, metal: 0.9, scale: 0.9, bump: 0.16, wear: 0.9 });
  const hot = bar(COLORS.pink, 2);
  [-1.5, 1.5].forEach((z) => {
    const m = new Mesh(turned(block(0.42, 0.42, 3.7, 0.05, 0.07), FLAT), metal);
    m.castShadow = true;
    m.position.set(0, 1.85, z);
    const strip = bars([[-0.22, 1.85, z, 0.04, 3.3, 0.1], [0.22, 1.85, z, 0.04, 3.3, 0.1], [0, 3.76, z, 0.5, 0.1, 0.5]], hot);
    gate.add(m, strip);
  });
  const beamTop = new Mesh(block(0.3, 0.26, 3, 0.03, 0.05), metal);
  beamTop.position.y = 3.35;
  const sheet = new Mesh(new PlaneGeometry(2.56, 3), solid(dial, '#000000', {
    to: '#050108', emissive: hatchMap ? '#ffffff' : COLORS.pink, emissiveMap: hatchMap, rough: 0.2, coat: 1, bump: 0.05, scale: 0.3, side: DoubleSide,
  }));
  sheet.rotation.y = Math.PI / 2;
  const scan = new Mesh(new BoxGeometry(0.08, 0.07, 2.6), hot);
  gate.add(beamTop, sheet, scan);
  scene.add(gate);

  // A loot crate on its own pad, easy to walk past.
  const chest = new Group();
  const ct = tiles[CHEST_AT];
  const out = Math.atan2(ct.cz, ct.cx);
  chest.position.set(ct.cx + Math.cos(out) * 2.9, 0, ct.cz + Math.sin(out) * 2.9);
  const islet = new Mesh(turned(plate(circle(1.15, 8, 5), [
    [[0, 0.25], [0, 0.25], [0.02, 0.2], [0.13, -0.2], [0.15, -0.25]], [[0.08, 0.25], [0.02, 0.23], [0, 0.17], [0.05, -0.18], [0.14, -0.25]],
  ]), FLAT), stuff(COLORS.slab, { to: '#23242c', rough: 0.72, scale: 0.55, bump: 0.5, wear: 0.9, wet: 1, shift: [7, 3, 5] }));
  islet.receiveShadow = true;
  const brim = new Mesh(new TorusGeometry(1.08, 0.026, 8, 40), bar(COLORS.gem, 1.15));
  brim.rotation.set(Math.PI / 2, 0, Math.PI / 8);
  brim.position.y = 0.41;
  const gold = solid(dial, COLORS.gem, { to: '#d8a222', rough: 0.24, metal: 1, emissive: COLORS.gem, emissiveIntensity: 0.9, scale: 1, bump: 0.05, wear: 0.4 });
  const shell = stuff('#2a2266', { to: '#2e3040', rough: 0.38, metal: 0.8, scale: 1.3, bump: 0.12, wear: 0.9 });
  const box = new Mesh(block(1.15, 0.6, 0.8, 0.04), shell);
  box.castShadow = true;
  box.position.y = 0.72;
  const boxEdges = edges(1.15, 0.6, 0.8, 0.045, gold);
  boxEdges.position.y = 0.72;
  const lid = new Group();
  const lidMesh = new Mesh(block(1.15, 0.26, 0.8, 0.05), shell);
  const lidEdges = edges(1.15, 0.26, 0.8, 0.045, gold);
  lidMesh.position.set(0, 0.15, 0.4);
  lidEdges.position.copy(lidMesh.position);
  lid.add(lidMesh, lidEdges);
  lid.position.set(0, 1.02, -0.4);
  const spill = shaft(1, 0.36, 2.6, COLORS.gem, 0.2);
  spill.position.y = 0.95;
  const jewel = stuff(COLORS.gem, { rough: 0.05, glass: 0.85, coat: 1, bump: 0, wear: 0, emissive: COLORS.gem, emissiveIntensity: 0.6 });
  const loot = [0, 1, 2].map(() => new Mesh(diamondGeometry(0.5), jewel));
  loot.forEach(m => m.scale.setScalar(0.15));
  chest.add(islet, brim, box, boxEdges, lid, spill, ...loot);
  scene.add(chest);

  // The diamond you follow: a lit core, a ring around it, and its trail.
  const gem = new Mesh(diamondGeometry(0.9), stuff(COLORS.gem, { rough: 0.04, glass: 0.9, coat: 1, bump: 0, wear: 0, emissive: COLORS.gem, emissiveIntensity: 0.55 }));
  const halo = new Mesh(new TorusGeometry(3.4, 0.07, 8, 64), bar(COLORS.gem, 1.6));
  gem.add(halo);
  const lamp = new PointLight(COLORS.gem, 20, 10, 1.7);
  const TRAIL = 16;
  const trail = new InstancedMesh(new BoxGeometry(1, 1, 1), bar(COLORS.gem, 1.3), TRAIL);
  trail.frustumCulled = false;
  scene.add(gem, lamp, trail);

  const paint = new Color();
  const look = new Vector3();
  const player = new Vector3();
  const spot = new Vector3();
  const final = new Vector3((DIAMOND.cx - 256) / UNIT, 0.55, (DIAMOND.cy - 256) / UNIT);
  const lastTile = tiles.length - 1;
  const tone = { ahead: new Color(COLORS.violet), behind: new Color(COLORS.cyan), here: new Color(COLORS.gem), lit: new Color('#b9f6ff'), black: new Color('#000000') };

  let raining = true;
  let shaded = true;
  /** Where the diamond stands at tile position s, hopping between tiles. */
  function playerAt(s, target) {
    const i = Math.floor(clamp(s, 0, lastTile));
    const j = Math.min(lastTile, i + 1);
    const f = clamp(s - i);
    const t = ease(f);
    return target.set(
      mix(tiles[i].cx, tiles[j].cx, t),
      mix(tiles[i].y, tiles[j].y, t) + Math.sin(f * Math.PI) * 0.75,
      mix(tiles[i].cz, tiles[j].cz, t),
    );
  }

  /** Pose everything for scroll position p. wide: room for a caption beside it. speed: how fast you scroll.
   *  real: how real it looks, 0 to 1, if not what belongs to p. */
  function update(p, time = 0, { aspect = 1.6, wide = true, speed = 0, real = realAt(p) } = {}) {
    const k = poseAt(p);
    const s = Math.min(k.s, lastTile);
    const up = k.top;
    dial.uReal.value = real;
    scene.environmentIntensity = real * 0.85;
    air.intensity = mix(1.5, 0.3, real);
    moon.intensity = mix(1.5, 1.7, real);
    city.intensity = mix(1.1, 1.9, real);
    moon.shadow.intensity = shaded ? real : 0;
    rain.visible = raining && real > 0.3 && up < 0.95;
    rain.material.uniforms.uOn.value = clamp((real - 0.3) / 0.5) * (1 - up);
    rain.material.uniforms.uTime.value = sky.material.uniforms.uTime.value = time;

    for (let i = 0; i < N; i++) {
      const lift = mix(-3.4, tiles[i].y, spring(clamp((s + k.lead - i) / 2.4 + 0.5)));
      const c = i > GATE_AT ? k.cover * clamp(i - (s + 0.8)) * (1 - up) : 0;
      covers.uOpen.value[i] = c > 0.01 ? c : 0;
      // Reached tiles turn cyan; the one you stand on is yours. At the end
      // the power runs down the whole path.
      const here = clamp((0.58 - Math.abs(s - i)) * 7) * (1 - up);
      const been = ease(clamp(s + 0.9 - i)) * (1 - here);
      const on = ease(clamp(up * 2.6 - 0.9 - (i / lastTile) * 0.7));
      paint.copy(tone.ahead).lerp(tone.behind, Math.max(been, on)).lerp(tone.here, here).multiplyScalar(1 + Math.max(been, here) * 0.7);
      glowing.uTile.value[i].set(paint.r, paint.g, paint.b, lift);
      paint.copy(tone.black).lerp(tone.lit, on * 0.95).multiplyScalar(1 + real * 0.25);
      move.uTile.value[i].set(paint.r, paint.g, paint.b, lift);
      if (i === FLAG_AT) flag.position.y = lift;
    }
    lids.visible = k.cover > 0.01 && up < 0.99;
    standing.uStand.value = 1 - ease(clamp(up * 1.6));
    posts.forEach((m) => { m.visible = standing.uStand.value > 0.01; });

    playerAt(s, player);
    const sink = clamp(k.lead + 6) * (1 - k.hero);
    gem.position.copy(player);
    gem.position.y += 1.15 + Math.sin(time * 2.2) * 0.07;
    gem.position.lerp(final, ease(up));
    gem.position.y += Math.sin(up * Math.PI) * 4;
    gem.rotation.set(-Math.PI / 2 * ease(up), (1 - up) * (time * 0.9 + s * 1.1), 0);
    gem.scale.setScalar(Math.max(0.001, mix(0.36, 1, ease(up)) * sink));
    gem.visible = sink > 0.01;
    gem.material.emissiveIntensity = mix(0.55, 1.15 + real * 4, up);
    halo.rotation.set(1.2 + Math.sin(time * 0.7) * 0.3, time * 1.3, 0);
    halo.scale.setScalar(Math.max(0.001, 1 - up));
    lamp.position.copy(gem.position);
    floorMat.uniforms.uLamp.value.set(COLORS.gem).multiplyScalar(5 * sink * (1 - up));
    moon.target.position.copy(player);
    moon.position.set(player.x - 9, player.y + 16, player.z + 8);
    lamp.intensity = 20 * sink * (1 - up * 0.6);
    for (let i = 0; i < TRAIL; i++) {
      const q = s - (i + 1) * 0.17;
      const size = q > 0 ? (1 - i / TRAIL) * 0.17 * sink * (1 - up) : 0;
      playerAt(Math.max(0, q), spot);
      dummy.position.set(spot.x + Math.sin(i * 2.4 + time) * 0.1, spot.y + 1.05, spot.z + Math.cos(i * 1.7 + time) * 0.1);
      dummy.rotation.set(time + i, i, Math.PI / 4);
      dummy.scale.setScalar(Math.max(0.0001, size));
      dummy.updateMatrix();
      trail.setMatrixAt(i, dummy.matrix);
    }
    trail.instanceMatrix.needsUpdate = true;

    books.forEach((m, i) => {
      const t = ease(clamp(k.books * 1.7 - i * 0.3));
      m.position.copy(m.userData.home);
      m.position.y += Math.sin(time * 1.4 + i) * 0.06;
      // They switch on like a screen: a line first, then the picture.
      m.scale.set(clamp(t * 2.5), Math.max(0.02, clamp(t * 1.8 - 0.8)), 1);
      m.rotation.set(-0.08, 0.42 - i * 0.34, 0);
      m.visible = t > 0.01;
    });
    flag.scale.set(1, Math.max(0.001, spring(k.flag)), 1);
    flag.visible = k.flag > 0.01 && up < 0.9;
    cloth.rotation.y = Math.sin(time * 2.6) * 0.16 - 0.5;
    cloth.material.emissiveIntensity = mix(0.9, 0.22, real);
    pole.material.emissiveIntensity = 0.5 * (1 - real);
    gold.emissiveIntensity = mix(0.9, 0.12, real);
    if (flag.visible) { // it ripples in steps, then like cloth
      for (let i = 0; i < weave.count; i++) {
        const [x, y] = [weave.getX(i), weave.getY(i)];
        const wave = (at) => (Math.sin(at * 5.2 - time * 5 + y * 1.1) * 0.11 + Math.sin(at * 9 - time * 7.3 - y * 2) * 0.03) * Math.min(1, at * 1.4);
        weave.setZ(i, mix(wave(Math.floor(x * 5) / 5), wave(x), real));
      }
      weave.needsUpdate = true;
      clothGeo.computeVertexNormals();
    }

    const gr = spring(k.gate);
    gate.position.y = mix(-5, gt.y, gr);
    gate.visible = gr > 0.01 && up < 0.98;
    const open = ease(k.lift);
    sheet.scale.y = Math.max(0.03, 1 - open * 0.96);
    sheet.position.y = 3.15 - 1.5 * sheet.scale.y;
    scan.position.y = mix(0.2 + (Math.sin(time * 1.6) * 0.5 + 0.5) * 2.8, 3.15 - 3 * sheet.scale.y, open);

    const cr = spring(k.chest);
    chest.position.y = mix(-3.4, 0.15, cr);
    chest.visible = cr > 0.01;
    chest.rotation.y = 0.5;
    const lidUp = ease(clamp(k.chest * 1.6 - 0.6));
    lid.rotation.x = -1.9 * lidUp;
    spill.visible = lidUp > 0.02;
    spill.material.uniforms.uOn.value = 0.2 * lidUp;
    loot.forEach((m, i) => {
      const t = ease(clamp(k.chest * 2 - 1 - i * 0.1));
      m.position.set((i - 1) * 0.62 * t, 0.8 + t * (1.15 + (i === 1 ? 0.35 : 0)) + Math.sin(time * 2 + i) * 0.06, 0.1);
      m.rotation.y = time + i;
      m.visible = t > 0.02;
    });

    for (const m of traffic) {
      m.userData.cars.forEach((c, i) => {
        const along = ((c.from + time * c.speed) % 120 - 60) * (c.back ? -1 : 1);
        dummy.rotation.set(0, 0, 0);
        dummy.position.set(c.turn ? along : c.line, 0.06, c.turn ? c.line : along);
        const fade = clamp((60 - Math.abs(along)) / 12);
        dummy.scale.set((c.turn ? c.long : 0.07) * fade + 0.0001, 0.05, (c.turn ? 0.07 : c.long) * fade + 0.0001);
        dummy.updateMatrix();
        m.setMatrixAt(i, dummy.matrix);
      });
      m.instanceMatrix.needsUpdate = true;
    }
    sign.visible = k.hero > 0.02;
    inner.rotation.z = time * 0.12;
    floorMat.uniforms.uTime.value = time;
    floorMat.uniforms.uRing.value = clamp((p - 0.085) / 0.11);
    floorMat.uniforms.uHere.value.copy(k.hero > 0.5 ? spot.set(0, 0, 400) : player);

    // Camera: around the diamond while walking, level with the grid at first.
    const tall = clamp((1.15 - aspect) / 0.6);
    const fov = mix(34, 44, tall) + Math.abs(speed) * 2.5 * (1 - k.hero);
    const dist = Math.max(0.1, k.dist * (1 + tall * (up > 0.5 ? 0.62 : 0.22)));
    const az = (k.az * Math.PI) / 180;
    const el = (k.el * Math.PI) / 180;
    look.copy(player);
    look.y = mix(player.y * 0.3 + 1, 0, up);
    look.lerp(new Vector3(0, 0, 0), up);
    camera.position.set(
      look.x + Math.sin(az) * Math.cos(el) * dist,
      look.y + Math.sin(el) * dist,
      look.z + Math.cos(az) * Math.cos(el) * dist,
    );
    if (k.hero > 0) {
      const h = ease(k.hero);
      camera.position.lerp(new Vector3(0, 3.2, 34), h);
      // Looking slightly up puts the horizon at HORIZON of the screen's height.
      const up2 = (HORIZON - 0.5) * 2 * Math.tan((fov * Math.PI) / 360);
      look.lerp(new Vector3(0, 3.2 + 34 * up2, 0), h);
    }
    camera.fov = fov;
    camera.aspect = aspect;
    camera.up.set(0, 1, 0);
    camera.lookAt(look);
    camera.rotateZ(speed * 0.035 * (1 - k.hero) * (1 - up));
    // Leave room for the caption: beside the scene, or under it on a phone.
    const shift = 1 - k.hero;
    const vw = 1000 * aspect; // setViewOffset takes the aspect from its size
    if (wide) camera.setViewOffset(vw, 1000, -0.19 * vw * shift, -38 * up, vw, 1000);
    else camera.setViewOffset(vw, 1000, 0, 150 * shift, vw, 1000);
    camera.updateProjectionMatrix();
    sky.position.copy(camera.position);
    return k;
  }

  function dispose() {
    scene.traverse((o) => {
      o.geometry?.dispose?.();
      o.material?.map?.dispose?.();
      o.material?.emissiveMap?.dispose?.();
      o.material?.uniforms?.uMap?.value?.dispose?.();
      o.material?.dispose?.();
    });
  }

  return {
    scene, camera, update, dispose, tiles, gem, dial, street: floor,
    /** Rain and shadows, on or off. */
    weather(rain, shadows) { raining = rain; shaded = shadows; },
  };
}
