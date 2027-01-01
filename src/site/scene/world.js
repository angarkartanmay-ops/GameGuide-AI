// The level the landing page walks you through: a small island chain in a
// cobalt sea, laid out as the GameGuide mark. You only see that at the end,
// from above, when the yellow diamond you followed lands in its place.
//
// This file builds the three.js objects and poses them for a scroll position.
// It owns no renderer, canvas or listeners, so it can be built and checked
// without a browser (tests/scene.test.mjs). scene/index.js draws it.

import {
  BoxGeometry, BufferGeometry, CanvasTexture, Color, ConeGeometry, CylinderGeometry, DirectionalLight, DoubleSide,
  ExtrudeGeometry, Float32BufferAttribute, Group, HemisphereLight, InstancedMesh, Mesh, MeshBasicMaterial,
  MeshLambertMaterial, Object3D, PerspectiveCamera, PlaneGeometry, RepeatWrapping, Scene, ShadowMaterial, Shape,
  IcosahedronGeometry, SRGBColorSpace, Vector3,
} from 'three';
import { G_PATH, G_STROKE, DIAMOND } from '../brandMark.js';

export const COLORS = {
  sky: '#dde7f7', sea: '#1c3fa8', deep: '#142f82', ink: '#0d1a3f', paper: '#fbfcff',
  gem: '#ffc428', flag: '#f2553d', side: '#a9bde9', leaf: '#2f9c7a', wave: '#4a6bd0',
};

const UNIT = 20; // mark units (the 512 grid) per world unit
const TILE = 27; // target tile length, in mark units
/** Where the sea meets the sky on the first screen; --horizon in site.css is the same. */
export const HORIZON = 0.68;
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const mix = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const spring = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - Math.cos(t * Math.PI * 2.2) * Math.exp(-4.4 * t) * (1 - t));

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

function prism(quad, cx, cz, inset, top, bottom) {
  const q = quad.map(([x, z]) => {
    const d = Math.hypot(x - cx, z - cz);
    return [x - cx - ((x - cx) / d) * inset, z - cz - ((z - cz) / d) * inset];
  });
  const pos = [];
  const tri = (...v) => v.forEach(p => pos.push(...p));
  const T = q.map(([x, z]) => [x, top, z]);
  const B = q.map(([x, z]) => [x, bottom, z]);
  // The quad's winding depends on the stroke's direction; face it up.
  const area = q.reduce((s, [x, z], i) => { const [u, w] = q[(i + 1) % 4]; return s + x * w - u * z; }, 0);
  const order = area > 0 ? [3, 2, 1, 0] : [0, 1, 2, 3];
  const [a, b, c, d] = order;
  tri(T[a], T[b], T[c], T[a], T[c], T[d]);
  const topCount = 6;
  order.forEach((i, k) => {
    const j = order[(k + 1) % 4];
    tri(T[i], B[i], B[j], T[i], B[j], T[j]);
  });
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  const uv = [];
  for (let i = 0; i < pos.length; i += 3) uv.push((pos[i] + cx) * 0.55, (pos[i + 2] + cz) * 0.55);
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.addGroup(0, topCount, 0);
  g.addGroup(topCount, pos.length / 3 - topCount, 1);
  g.computeVertexNormals();
  return g;
}

/** A diamond: the mark's rounded square, turned 45°, centred on the origin. */
function diamondGeometry(depth) {
  const s = DIAMOND.size / UNIT / 2;
  const r = (DIAMOND.rx * 1.6) / UNIT;
  const sh = new Shape();
  sh.moveTo(-s + r, -s).lineTo(s - r, -s).absarc(s - r, -s + r, r, -Math.PI / 2, 0)
    .lineTo(s, s - r).absarc(s - r, s - r, r, 0, Math.PI / 2)
    .lineTo(-s + r, s).absarc(-s + r, s - r, r, Math.PI / 2, Math.PI)
    .lineTo(-s, -s + r).absarc(-s + r, -s + r, r, Math.PI, Math.PI * 1.5);
  const g = new ExtrudeGeometry(sh, { depth, bevelEnabled: true, bevelSize: 0.12, bevelThickness: 0.12, bevelSegments: 2, curveSegments: 4 });
  g.translate(0, 0, -depth / 2);
  g.rotateZ(Math.PI / 4);
  return g;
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
  g.fillStyle = COLORS.ink;
  g.fillRect(0, 0, 128, 128);
  g.strokeStyle = '#33477f';
  g.lineWidth = 22;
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

/** One page of something it read: a coloured masthead, then lines of text. */
function page(color, title) {
  const c = canvas(256, 340);
  if (!c) return null;
  const g = c.getContext('2d');
  g.fillStyle = COLORS.paper;
  g.fillRect(0, 0, 256, 340);
  g.fillStyle = color;
  g.fillRect(0, 0, 256, 84);
  g.fillStyle = color === COLORS.gem ? COLORS.ink : '#fff';
  g.font = '700 36px Archivo, sans-serif';
  g.fillText(title, 20, 55);
  g.fillStyle = '#b4c4e6';
  [200, 216, 176, 210, 120, 204, 188].forEach((w, i) => g.fillRect(20, 112 + i * 30, w, 12));
  return texture(c);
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

export function buildWorld() {
  const scene = new Scene();
  scene.background = new Color(COLORS.sky);
  const camera = new PerspectiveCamera(34, 1, 0.5, 900);
  const lambert = (color, extra) => new MeshLambertMaterial({ color, ...extra });
  const shadow = (m) => { m.castShadow = true; m.receiveShadow = true; return m; };

  const sun = new DirectionalLight('#fff6e0', 2.3);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -13, right: 13, top: 13, bottom: -13, near: 1, far: 60 });
  sun.shadow.bias = -0.0008;
  sun.shadow.normalBias = 0.03;
  scene.add(sun, sun.target, new HemisphereLight('#ffffff', '#8fa6e0', 2.1));

  // The sea: a flat colour to a crisp horizon, a second sheet for shadows.
  const sea = new Mesh(new PlaneGeometry(1600, 1600), new MeshBasicMaterial({ color: COLORS.sea }));
  sea.rotation.x = -Math.PI / 2;
  const shade = new Mesh(new PlaneGeometry(60, 60), new ShadowMaterial({ color: COLORS.deep, opacity: 0.75 }));
  shade.rotation.x = -Math.PI / 2;
  shade.position.y = 0.01;
  shade.receiveShadow = true;
  scene.add(sea, shade);

  // Map-style wave ticks.
  const waves = new InstancedMesh(new PlaneGeometry(1, 0.09), new MeshBasicMaterial({ color: COLORS.wave }), 130);
  const dummy = new Object3D();
  const spots = [];
  let seed = 7;
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  while (spots.length < 130) {
    const x = (rand() - 0.5) * 90;
    const z = (rand() - 0.5) * 90;
    spots.push([x, z, 0.5 + rand() * 1.1, rand() * 6]);
  }
  scene.add(waves);

  const tiles = buildTiles();
  const topMat = lambert(COLORS.paper);
  const sideMat = lambert(COLORS.side);
  const hatchMap = hatch();
  const lidMat = lambert(hatchMap ? '#ffffff' : COLORS.ink, { map: hatchMap });
  const lidSide = lambert(COLORS.ink);
  const island = new Group();
  const ground = tiles.map((t) => {
    const g = new Group();
    g.position.set(t.cx, 0, t.cz);
    g.add(shadow(new Mesh(prism(t.quad, t.cx, t.cz, 0.07, 0, -1.7), [topMat, sideMat])));
    const lid = shadow(new Mesh(prism(t.quad, t.cx, t.cz, 0.05, 0.14, 0.02), [lidMat, lidSide]));
    g.add(lid);
    island.add(g);
    return { g, lid };
  });
  scene.add(island);

  // Trees, standing on tiles and off the walking line.
  const leaf = lambert(COLORS.leaf);
  const trunk = lambert('#8a5a3c');
  const side = (i, k) => { // a point across the tile, k = -1 (left edge) to 1 (right)
    const t = tiles[i];
    return [Math.sin(t.angle) * -k * 1.5, Math.cos(t.angle) * k * 1.5];
  };
  [[1, -0.72, 1], [3, 0.7, 0.8], [4, -0.74, 1.15], [8, 0.72, 0.9], [12, -0.72, 1.1], [13, 0.74, 0.75], [18, 0.7, 1.05], [19, -0.74, 0.8], [24, -0.7, 1.1], [26, 0.74, 0.85]].forEach(([i, k, size]) => {
    const tree = new Group();
    const a = shadow(new Mesh(new ConeGeometry(0.5, 1, 7), leaf));
    a.position.y = 0.85;
    const b = shadow(new Mesh(new ConeGeometry(0.38, 0.8, 7), leaf));
    b.position.y = 1.4;
    const c = shadow(new Mesh(new CylinderGeometry(0.1, 0.12, 0.45, 6), trunk));
    c.position.y = 0.2;
    tree.add(a, b, c);
    const [x, z] = side(i, k);
    tree.position.set(x, 0, z);
    tree.scale.setScalar(size * 0.8);
    ground[i].g.add(tree);
  });

  // The three things it reads, standing in the water beside the path.
  const books = [['Wiki', COLORS.flag], ['Patch', COLORS.gem], ['Web', COLORS.leaf]].map(([name, color], i) => {
    const map = page(color, name);
    const face = lambert(map ? '#ffffff' : color, { map });
    const edge = lambert(COLORS.paper);
    const m = shadow(new Mesh(new BoxGeometry(1.75, 2.3, 0.16), [edge, edge, edge, edge, face, edge]));
    const t = tiles[5 + i * 1.5 | 0];
    m.userData.home = new Vector3(t.cx - 2.9 + i * 1.15, 1.45, t.cz - 2.2 - i * 0.55 + (i === 0 ? 1.3 : 0));
    scene.add(m);
    return m;
  });

  // Checkpoint flag.
  const flag = new Group();
  const pole = shadow(new Mesh(new CylinderGeometry(0.07, 0.07, 3, 8), lambert(COLORS.ink)));
  pole.position.y = 1.5;
  const clothShape = new Shape();
  clothShape.moveTo(0, 0).lineTo(1.5, -0.5).lineTo(0, -1);
  const cloth = shadow(new Mesh(new ExtrudeGeometry(clothShape, { depth: 0.06, bevelEnabled: false }), lambert(COLORS.flag)));
  cloth.position.set(0.06, 2.95, -0.03);
  flag.add(pole, cloth);
  const [fx, fz] = side(FLAG_AT, -0.66);
  flag.position.set(fx, 0, fz);
  ground[FLAG_AT].g.add(flag);

  // The spoiler curtain: two posts and a hatched sheet across the path.
  const gate = new Group();
  const gt = tiles[GATE_AT];
  gate.position.set(gt.cx, gt.y, gt.cz);
  gate.rotation.y = -gt.angle;
  const post = lambert(COLORS.paper);
  [-1.45, 1.45].forEach((z) => {
    const m = shadow(new Mesh(new BoxGeometry(0.34, 3.5, 0.34), post));
    m.position.set(0, 1.75, z);
    const cap = shadow(new Mesh(new BoxGeometry(0.5, 0.2, 0.5), lambert(COLORS.gem)));
    cap.position.set(0, 3.6, z);
    gate.add(m, cap);
  });
  const beam = shadow(new Mesh(new BoxGeometry(0.3, 0.34, 3.2), post));
  beam.position.y = 3.25;
  const sheet = new Mesh(new PlaneGeometry(2.56, 3), lambert(hatchMap ? '#ffffff' : COLORS.ink, { map: hatchMap, side: DoubleSide }));
  sheet.rotation.y = Math.PI / 2;
  sheet.castShadow = true;
  gate.add(beam, sheet);
  scene.add(gate);

  // A chest on its own islet, easy to walk past.
  const chest = new Group();
  const ct = tiles[CHEST_AT];
  const out = Math.atan2(ct.cz, ct.cx);
  chest.position.set(ct.cx + Math.cos(out) * 2.9, 0, ct.cz + Math.sin(out) * 2.9);
  const islet = shadow(new Mesh(new CylinderGeometry(1.15, 1.25, 1.6, 9), [sideMat, topMat, sideMat]));
  islet.position.y = -0.4;
  const wood = lambert(COLORS.flag);
  const box = shadow(new Mesh(new BoxGeometry(1.15, 0.6, 0.8), wood));
  box.position.y = 0.7;
  const lid = new Group();
  const lidMesh = shadow(new Mesh(new CylinderGeometry(0.4, 0.4, 1.15, 12, 1, false, 0, Math.PI), wood));
  lidMesh.rotation.set(0, 0, Math.PI / 2);
  lidMesh.rotation.order = 'YXZ';
  lidMesh.position.z = 0.4;
  lid.add(lidMesh);
  lid.position.set(0, 1, -0.4);
  const band = shadow(new Mesh(new BoxGeometry(0.2, 0.3, 0.1), lambert(COLORS.gem)));
  band.position.set(0, 0.92, 0.43);
  const loot = [0, 1, 2].map(() => shadow(new Mesh(diamondGeometry(0.5), lambert(COLORS.gem))));
  loot.forEach(m => m.scale.setScalar(0.15));
  chest.add(islet, box, lid, band, ...loot);
  scene.add(chest);

  // The diamond you follow.
  const gem = shadow(new Mesh(diamondGeometry(0.9), new MeshLambertMaterial({ color: COLORS.gem, emissive: COLORS.gem, emissiveIntensity: 0.16 })));
  gem.geometry.scale(1, 1, 1);
  scene.add(gem);

  // Clouds on the horizon, for the first screen.
  const puff = new IcosahedronGeometry(1, 2);
  const white = new MeshLambertMaterial({ color: '#ffffff', emissive: '#ffffff', emissiveIntensity: 0.35 });
  const clouds = [[-62, 15, -150, 1.2], [-16, 25, -190, 1], [40, 11, -170, 1.5], [88, 30, -210, 1.3], [-120, 34, -230, 1.6]].map(([x, y, z, s]) => {
    const c = new Group();
    [[0, 0, 5], [6, -0.8, 3.8], [-6, -1, 3.6], [11, -1.8, 2.2], [-10.5, -1.8, 2.1]].forEach(([a, b, r]) => {
      const m = new Mesh(puff, white);
      m.position.set(a, b, 0);
      m.scale.set(r * 1.15, r * 0.8, r * 0.6);
      c.add(m);
    });
    c.position.set(x, y, z);
    c.scale.setScalar(s);
    scene.add(c);
    return c;
  });

  const look = new Vector3();
  const player = new Vector3();
  const final = new Vector3((DIAMOND.cx - 256) / UNIT, 0.55, (DIAMOND.cy - 256) / UNIT);
  const lastTile = tiles.length - 1;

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

  /** Pose everything for scroll position p. wide: room for a caption beside it. */
  function update(p, time = 0, { aspect = 1.6, wide = true } = {}) {
    const k = poseAt(p);
    const s = Math.min(k.s, lastTile);

    ground.forEach(({ g, lid: cover }, i) => {
      const r = spring(clamp((s + k.lead - i) / 2.4 + 0.5));
      g.position.y = mix(-2.6, tiles[i].y, r);
      g.visible = r > 0.01;
      const c = i > GATE_AT ? k.cover * clamp(i - (s + 0.8)) * (1 - k.top) : 0;
      cover.visible = c > 0.01;
      cover.scale.setScalar(Math.max(0.001, c));
      cover.rotation.z = (1 - c) * 1.2;
    });

    playerAt(s, player);
    const up = k.top;
    const sink = clamp(k.lead + 6) * (1 - k.hero);
    gem.position.copy(player);
    gem.position.y += 1.15 + Math.sin(time * 2.2) * 0.07;
    gem.position.lerp(final, ease(up));
    gem.position.y += Math.sin(up * Math.PI) * 4;
    gem.rotation.set(-Math.PI / 2 * ease(up), (1 - up) * (time * 0.9 + s * 1.1), 0);
    gem.scale.setScalar(Math.max(0.001, mix(0.36, 1, ease(up)) * sink));
    gem.visible = sink > 0.01;

    books.forEach((m, i) => {
      const t = spring(clamp(k.books * 1.5 - i * 0.22));
      m.position.copy(m.userData.home);
      m.position.y = mix(-1.8, m.userData.home.y, t) + Math.sin(time * 1.4 + i) * 0.05;
      m.rotation.set(-0.12, 0.42 - i * 0.34 + (1 - t) * 2, 0.04 * (i - 1));
      m.visible = t > 0.01;
    });
    flag.scale.set(1, Math.max(0.001, spring(k.flag)), 1);
    flag.visible = k.flag > 0.01 && up < 0.9;
    cloth.rotation.y = Math.sin(time * 2.6) * 0.16 - 0.5;

    const gr = spring(k.gate);
    gate.position.y = mix(-4, gt.y, gr);
    gate.visible = gr > 0.01;
    const open = ease(k.lift);
    sheet.scale.y = Math.max(0.03, 1 - open * 0.94);
    sheet.position.y = 3.1 - 1.5 * sheet.scale.y;

    const cr = spring(k.chest);
    chest.position.y = mix(-3, 0.15, cr);
    chest.visible = cr > 0.01;
    chest.rotation.y = 0.5;
    lid.rotation.x = -1.9 * ease(clamp(k.chest * 1.6 - 0.6));
    loot.forEach((m, i) => {
      const t = ease(clamp(k.chest * 2 - 1 - i * 0.1));
      m.position.set((i - 1) * 0.62 * t, 0.8 + t * (1.15 + (i === 1 ? 0.35 : 0)) + Math.sin(time * 2 + i) * 0.06, 0.1);
      m.rotation.y = time + i;
      m.visible = t > 0.02;
    });

    spots.forEach(([x, z, w, ph], i) => {
      dummy.position.set(x, 0.02, z);
      dummy.rotation.set(-Math.PI / 2, 0, 0);
      dummy.scale.set(Math.max(0.001, w * (0.65 + 0.35 * Math.sin(time * 0.8 + ph))), 1, 1);
      dummy.updateMatrix();
      waves.setMatrixAt(i, dummy.matrix);
    });
    waves.instanceMatrix.needsUpdate = true;
    clouds.forEach((c, i) => { c.position.x += Math.sin(time * 0.05 + i) * 0.002; c.visible = k.hero > 0.02; });

    // Camera: around the diamond while walking, level with the sea at first.
    const tall = clamp((1.15 - aspect) / 0.6);
    const fov = mix(34, 44, tall);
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
    // Leave room for the caption: beside the scene, or under it on a phone.
    const shift = 1 - k.hero;
    const vw = 1000 * aspect; // setViewOffset takes the aspect from its size
    if (wide) camera.setViewOffset(vw, 1000, -0.19 * vw * shift, -38 * up, vw, 1000);
    else camera.setViewOffset(vw, 1000, 0, 150 * shift, vw, 1000);
    camera.updateProjectionMatrix();

    sun.target.position.set(mix(player.x, 0, up), 0, mix(player.z, 0, up));
    sun.position.set(sun.target.position.x - 9, 20, sun.target.position.z + 8);
    return k;
  }

  function dispose() {
    scene.traverse((o) => {
      o.geometry?.dispose?.();
      for (const m of [o.material].flat()) { m?.map?.dispose?.(); m?.dispose?.(); }
    });
    sun.shadow.map?.dispose?.();
  }

  return { scene, camera, update, dispose, tiles, gem };
}
