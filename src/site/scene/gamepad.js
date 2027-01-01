// The controller that comes apart in "Also in your bag". Our own design, cut
// with the mark's 45° corners and built in layers: back shell, motors and
// battery, board, lit seam, front shell, controls. Modelled two units wide,
// centred on the origin, facing +z.
//
// Built the way the sculpting skill asks: silhouette first, then the layers,
// then the parts on them, then materials and light. Left and right are mirror
// images, never rotations.

import {
  BoxGeometry, CanvasTexture, Color, CylinderGeometry, ExtrudeGeometry, Group, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, PlaneGeometry, Shape, SRGBColorSpace, TorusGeometry,
} from 'three';
import { G_PATH, G_STROKE, DIAMOND } from '../brandMark.js';
import { COLORS, bars } from './world.js';

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const mix = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);

/** What each stop of the list lights up, in the order of KitSection, and how the pad turns to show it. */
export const STOPS = [
  { part: 'dpad', ry: 0.42, rx: 0.3 },
  { part: 'capture', ry: -0.1, rx: 0.5 },
  { part: 'triggers', ry: -0.55, rx: -0.55 },
  { part: 'share', ry: 0.16, rx: 0.5 },
  { part: 'seam', ry: 0.75, rx: 0.12 },
  { part: 'sticks', ry: -0.42, rx: 0.34 },
];

// The right half of the outline, top centre to bottom centre.
const HALF = [[0, 0.4], [0.3, 0.4], [0.36, 0.46], [0.68, 0.46], [0.84, 0.3], [1, -0.3], [1, -0.56], [0.88, -0.68], [0.74, -0.68], [0.48, -0.3], [0, -0.3]];

// The same, 0.07 further in: the hole in the lit seam.
const INSIDE = [[0, 0.33], [0.27, 0.33], [0.34, 0.39], [0.65, 0.39], [0.78, 0.27], [0.93, -0.3], [0.93, -0.53], [0.85, -0.61], [0.78, -0.61], [0.53, -0.23], [0, -0.23]];

function outline(scale = 1, half = HALF) {
  const s = new Shape();
  const all = [...half, ...half.slice(1, -1).reverse().map(([x, y]) => [-x, y])];
  all.forEach(([x, y], i) => s[i ? 'lineTo' : 'moveTo'](x * scale, (y + 0.08) * scale - 0.08));
  s.closePath();
  return s;
}

const slab = (shape, depth, bevel = 0.02, segments = 2) => {
  const g = new ExtrudeGeometry(shape, { depth, bevelEnabled: bevel > 0, bevelSize: bevel, bevelThickness: bevel, bevelSegments: segments });
  g.translate(0, 0, -depth / 2);
  return g;
};

function cut(w, h, c) { // a rectangle with the mark's corners
  const [x, y] = [w / 2, h / 2];
  const s = new Shape();
  s.moveTo(-x + c, y).lineTo(x - c, y).lineTo(x, y - c).lineTo(x, -y + c).lineTo(x - c, -y).lineTo(-x + c, -y).lineTo(-x, -y + c).lineTo(-x, y - c).closePath();
  return s;
}

function cross(r, t) {
  const s = new Shape();
  [[-t, r], [t, r], [t, t], [r, t], [r, -t], [t, -t], [t, -r], [-t, -r], [-t, -t], [-r, -t], [-r, t], [-t, t]].forEach(([x, y], i) => s[i ? 'lineTo' : 'moveTo'](x, y));
  return s.closePath();
}

function plate() {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = COLORS.void;
  g.fillRect(0, 0, 256, 256);
  g.scale(0.5, 0.5);
  g.strokeStyle = COLORS.text;
  g.lineWidth = G_STROKE;
  g.stroke(new Path2D(G_PATH));
  g.translate(DIAMOND.cx, DIAMOND.cy);
  g.rotate(Math.PI / 4);
  g.fillStyle = COLORS.gem;
  g.fillRect(-DIAMOND.size / 2, -DIAMOND.size / 2, DIAMOND.size, DIAMOND.size);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
}

export function buildGamepad() {
  const group = new Group();
  const solid = (color, roughness = 0.38, metalness = 0.3) => new MeshStandardMaterial({ color, roughness, metalness });
  const shell = solid('#1c1754');
  const dark = solid('#0f0c33', 0.5);
  const cap = solid('#2c2579', 0.3);

  // One light per part, so each can be turned up by itself.
  const lights = {};
  const lit = (part, color, base = 0.55) => {
    const material = new MeshBasicMaterial({ color });
    (lights[part] ||= []).push({ material, color: new Color(color), base });
    return material;
  };

  const layer = (z) => { const g = new Group(); g.userData.z = z; group.add(g); return g; };
  const back = layer(-1.05);
  const gut = layer(-0.62);
  const board = layer(-0.2);
  const seam = layer(0.14);
  const face = layer(0.52);
  const keys = layer(0.96);
  const rest = new Map([[back, -0.085], [gut, -0.03], [board, 0], [seam, 0], [face, 0.085], [keys, 0.16]]);
  const put = (parent, geometry, material, x = 0, y = 0, z = 0) => {
    const m = new Mesh(geometry, material);
    m.position.set(x, y, z);
    parent.add(m);
    return m;
  };

  put(back, slab(outline(), 0.1, 0.05, 3), shell);
  put(face, slab(outline(), 0.09, 0.045, 3), shell);
  const ring = outline(1.028);
  ring.holes.push(outline(1, INSIDE));
  put(seam, slab(ring, 0.02, 0.004, 1), lit('seam', COLORS.cyan, 1));

  // Battery and the two motors.
  put(gut, slab(cut(0.62, 0.3, 0.05), 0.07, 0.01), dark, 0, 0.1);
  gut.add(bars([[0, 0.1, 0.05, 0.5, 0.02, 0.012], [0, 0.02, 0.05, 0.5, 0.02, 0.012]], lit('inside', COLORS.gem, 0.9)));
  for (const s of [-1, 1]) {
    const m = put(gut, new CylinderGeometry(0.1, 0.1, 0.2, 14), cap, s * 0.82, -0.36);
    m.rotation.z = s * 0.2;
    put(m, new CylinderGeometry(0.104, 0.104, 0.03, 14), lit('inside', COLORS.pink, 1));
  }

  // The board: traces that run at 45°, like everything else here.
  put(board, slab(outline(0.9), 0.018, 0, 0), dark);
  const traces = [];
  for (const s of [-1, 1]) for (let i = 0; i < 6; i++) {
    traces.push([s * (0.3 + i * 0.05), 0.24 - i * 0.055, 0.014, 0.46 - i * 0.04, 0.011, 0.006], [s * (0.14 + i * 0.03), 0.02 - i * 0.03, 0.014, 0.011, 0.22, 0.006]);
  }
  board.add(bars(traces, lit('inside', COLORS.cyan, 0.75)));
  put(board, slab(cut(0.22, 0.22, 0.03), 0.03, 0.004), cap, 0, 0.1, 0.02);

  // Sticks: collar, stem, dished cap with a lit rim.
  for (const [x, y] of [[-0.58, 0.2], [0.3, -0.08]]) {
    const g = new Group();
    g.position.set(x, y, 0);
    keys.add(g);
    put(g, new TorusGeometry(0.155, 0.02, 8, 8), lit('sticks', COLORS.cyan), 0, 0, -0.03);
    const stem = put(g, new CylinderGeometry(0.06, 0.09, 0.12, 12), dark, 0, 0, 0.02);
    const top = put(g, new CylinderGeometry(0.125, 0.11, 0.05, 16), cap, 0, 0, 0.1);
    stem.rotation.x = top.rotation.x = Math.PI / 2;
    put(g, new TorusGeometry(0.095, 0.011, 6, 24), lit('sticks', COLORS.cyan), 0, 0, 0.127);
    g.userData.stick = x < 0 ? 0 : 2;
  }
  // D-pad.
  const pad = new Group();
  pad.position.set(-0.3, -0.08, 0);
  keys.add(pad);
  put(pad, slab(cross(0.165, 0.058), 0.05, 0.012), cap);
  put(pad, slab(cross(0.182, 0.074), 0.01, 0.004, 1), lit('dpad', COLORS.gem), 0, 0, -0.025);
  // Face keys: four of the brand's diamonds.
  [[0, 1, COLORS.gem], [1, 0, COLORS.pink], [0, -1, COLORS.cyan], [-1, 0, COLORS.violet]].forEach(([x, y, color]) => {
    const m = put(keys, slab(cut(0.092, 0.092, 0.012), 0.045, 0.01), lit('face', color, 0.95), 0.58 + x * 0.115, 0.2 + y * 0.115, -0.01);
    m.rotation.z = Math.PI / 4;
  });
  // Centre plate, with capture and share either side of it.
  put(keys, slab(cut(0.27, 0.25, 0.05), 0.02, 0.006), dark, 0, 0.13, -0.03);
  const art = plate();
  put(keys, new PlaneGeometry(0.2, 0.2), new MeshBasicMaterial({ color: art ? '#ffffff' : COLORS.void, map: art }), 0, 0.13, -0.012);
  put(keys, slab(cut(0.1, 0.045, 0.014), 0.03, 0.006), lit('capture', COLORS.cyan), -0.22, 0.25, -0.02);
  put(keys, slab(cut(0.1, 0.045, 0.014), 0.03, 0.006), lit('share', COLORS.pink), 0.22, 0.25, -0.02);

  // Bumpers on the front half, triggers on the back one.
  for (const s of [-1, 1]) {
    put(face, slab(cut(0.36, 0.09, 0.03), 0.07, 0.012), cap, s * 0.53, 0.53, -0.02);
    const t = put(back, new BoxGeometry(0.28, 0.2, 0.16), cap, s * 0.55, 0.5, -0.09);
    t.rotation.x = -0.35;
    t.add(bars([[0, 0.104, 0, 0.24, 0.012, 0.1], [0, 0, -0.086, 0.24, 0.02, 0.012]], lit('triggers', COLORS.gem)));
  }

  const layers = [...rest.keys()];
  /** Returns how far Stealth has turned the lights down, 0 to 1.
   *  at: which stop (0 to 5, fractions between). open: 0 whole, 1 apart. */
  function pose(at, open, time) {
    const i = Math.floor(clamp(at, 0, STOPS.length - 1));
    const j = Math.min(STOPS.length - 1, i + 1);
    const f = ease(clamp(at - i));
    const e = ease(open);
    layers.forEach((g) => { g.position.z = mix(rest.get(g), g.userData.z, e) + Math.sin(time * 0.9 + g.userData.z * 4) * 0.012 * e; });
    const weight = (part) => (STOPS[i].part === part ? 1 - f : 0) + (STOPS[j].part === part && j !== i ? f : 0);
    const hush = weight('seam') * e; // Stealth: everything else goes dark
    for (const [part, list] of Object.entries(lights)) {
      const w = weight(part) * e;
      for (const l of list) l.material.color.copy(l.color).multiplyScalar(part === 'seam' ? mix(l.base, 0.32, hush) : mix(l.base + w * 1.5, 0.04, hush));
    }
    for (const g of keys.children) if (g.userData.stick !== undefined) g.rotation.set(Math.sin(time * 1.3 + g.userData.stick) * 0.22 * weight('sticks'), Math.cos(time * 1.3 + g.userData.stick) * 0.22 * weight('sticks'), 0);
    group.rotation.set(mix(STOPS[i].rx, STOPS[j].rx, f) + Math.sin(time * 0.6) * 0.03, mix(STOPS[i].ry, STOPS[j].ry, f) + Math.sin(time * 0.45) * 0.07 - (1 - e) * 2.4, 0);
    return hush;
  }

  return {
    group,
    pose,
    dispose() { group.traverse((o) => { o.geometry?.dispose?.(); o.material?.map?.dispose?.(); o.material?.dispose?.(); }); },
  };
}
