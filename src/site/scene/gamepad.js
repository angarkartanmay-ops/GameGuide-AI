// The controller that comes apart in "Also in your bag". Our own design, cut
// with the mark's 45° corners and built in layers: back shell, motors and
// battery, board, lit seam, front shell, controls. Modelled two units wide,
// centred on the origin, facing +z.
//
// Built the way the sculpting skill asks: silhouette first, then the layers,
// then the parts on them, then materials and light. Left and right are mirror
// images, never rotations. It arrives blocky and turns real (see real.js) as
// you read down the list.

import { CanvasTexture, Color, Group, Mesh, MeshBasicMaterial, PlaneGeometry, SRGBColorSpace } from 'three';
import { G_PATH, G_STROKE, DIAMOND } from '../brandMark.js';
import { block, circle, clamp, corners, ease, edge, glow, makeDial, mix, plate, solid, turned } from './real.js';
import { COLORS, bars } from './world.js';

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

// Both halves, anticlockwise.
const OUTLINE = [...HALF.slice(1).map(([x, y]) => [-x, y]), ...HALF.slice(0, -1).reverse()].filter(([x]) => x !== 0);
const cut = (w, h, c) => { // a rectangle with the mark's corners
  const [x, y] = [w / 2, h / 2];
  return [[-x + c, -y], [x - c, -y], [x, -y + c], [x, y - c], [x - c, y], [-x + c, y], [-x, y - c], [-x, -y + c]];
};
const cross = (r, t) => [[t, r], [-t, r], [-t, t], [-r, t], [-r, -t], [-t, -t], [-t, -r], [t, -r], [t, -t], [r, -t], [r, t], [t, t]];
/** A shape cut from a sheet d thick, its edges worn to r, its corners to round. */
const slab = (points, d, r = 0.015, round = r) => plate(corners(points, round, 3), edge(d, r));
/** A turned part facing you: [inset from r, z] from its front to its back, blocky and real. */
const disc = (r, blocky, real, sides = 8, k = 4, options) => plate(circle(r, sides, k), [blocky, real], options);

function badge() {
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

export function buildGamepad({ noise } = {}) {
  const dial = makeDial(noise);
  const group = new Group();
  const stuff = (color, extra) => solid(dial, color, { morph: true, grid: 3, ...extra });
  const shell = stuff('#1c1754', { to: '#1a1b25', rough: 0.4, scale: 2.6, bump: 0.2, wear: 0.35 });
  const dark = stuff('#0f0c33', { to: '#0c0d12', rough: 0.62, scale: 2, bump: 0.16, wear: 0.4 });
  const cap = stuff('#2c2579', { to: '#22242f', rough: 0.36, scale: 3, bump: 0.12, wear: 0.4 });
  const rubber = stuff('#2c2579', { to: '#101116', rough: 0.9, scale: 5, bump: 0.5, wear: 0.5 });
  const steel = stuff('#2c2579', { to: '#a6abb8', rough: 0.3, metal: 1, scale: 2, bump: 0.1, wear: 0.6 });
  const mask = stuff('#0f0c33', { to: '#06231c', rough: 0.34, scale: 2, bump: 0.05, wear: 0.5, coat: 0.8 });

  // One light per part, so each can be turned up by itself.
  const lights = {};
  const lit = (part, color, base = 0.55) => {
    const material = glow(dial, color, 1, { morph: true });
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

  const hull = corners(OUTLINE, 0.1, 6);
  // Each half is domed: square-edged at first, then rounded into your palm.
  const dome = (h, deep) => plate(hull, [
    [[0.03, h], [0.03, h], [0.03, h], [0, h - 0.03], [0, h - 0.03], [0, 0], [0, 0]],
    [[0.095, h + deep], [0.06, h + deep * 0.72], [0.03, h - 0.002], [0.01, h - 0.03], [0, h - 0.06], [0, 0.008], [0.01, 0]],
  ]);
  put(back, dome(0.1, 0.035), shell, 0, 0, 0.04).rotation.y = Math.PI;
  put(face, dome(0.1, 0.018), shell, 0, 0, -0.045);
  for (const s of [-1, 1]) for (const [x, y] of [[0.9, -0.5], [0.62, 0.36]]) { // screws
    put(back, disc(0.026, [[0, 0.004], [0, 0.004], [0, 0.004], [0, -0.01]], [[0.016, -0.006], [0.012, 0.003], [0.004, 0.004], [0, -0.01]], 6), steel, s * x, y, -0.088).rotation.y = Math.PI;
  }
  put(seam, plate(hull, [
    [[-0.028, 0.012], [-0.028, 0], [-0.028, -0.012], [0.06, -0.012], [0.06, 0.012]],
    [[0, 0.011], [-0.01, 0], [0, -0.011], [0.018, -0.011], [0.018, 0.011]],
  ], { open: true }), lit('seam', COLORS.cyan, 1));

  // Battery and the two motors.
  put(gut, slab(cut(0.62, 0.3, 0.05), 0.07, 0.012, 0.02), dark, 0, 0.1);
  gut.add(bars([[0, 0.1, 0.05, 0.5, 0.02, 0.012], [0, 0.02, 0.05, 0.5, 0.02, 0.012]], lit('inside', COLORS.gem, 0.9)));
  for (const s of [-1, 1]) {
    const m = put(gut, turned(disc(0.1, [[0, 0.1], [0, 0.1], [0, -0.1], [0, -0.1]], [[0.012, 0.1], [0, 0.088], [0, -0.088], [0.012, -0.1]], 8), -Math.PI / 2), steel, s * 0.82, -0.36);
    m.rotation.z = s * 0.2;
    put(m, turned(disc(0.104, [[0, 0.015], [0, 0], [0, -0.015]], [[0.004, 0.012], [0, 0], [0.004, -0.012]], 8), -Math.PI / 2), lit('inside', COLORS.pink, 1));
  }

  // The board: traces that run at 45°, like everything else here.
  put(board, slab(OUTLINE.map(([x, y]) => [x * 0.9, (y + 0.08) * 0.9 - 0.08]), 0.018, 0.002, 0.07), mask);
  const traces = [];
  for (const s of [-1, 1]) for (let i = 0; i < 6; i++) {
    traces.push([s * (0.3 + i * 0.05), 0.24 - i * 0.055, 0.014, 0.46 - i * 0.04, 0.011, 0.006], [s * (0.14 + i * 0.03), 0.02 - i * 0.03, 0.014, 0.011, 0.22, 0.006]);
  }
  board.add(bars(traces, lit('inside', COLORS.cyan, 0.75)));
  put(board, slab(cut(0.22, 0.22, 0.03), 0.03, 0.004), steel, 0, 0.1, 0.02);
  // Small parts either side of the chip, soldered down.
  const chip = block(0.05, 0.028, 0.02, 0.003);
  for (const s of [-1, 1]) for (let i = 0; i < 5; i++) put(board, chip, i % 2 ? dark : steel, s * (0.17 + i * 0.07), -0.14 + (i % 3) * 0.02, 0.018);

  // Sticks: collar, stem, dished cap with a lit rim.
  for (const [x, y] of [[-0.58, 0.2], [0.3, -0.08]]) {
    const g = new Group();
    g.position.set(x, y, 0);
    keys.add(g);
    put(g, disc(0.176, [[0.042, -0.01], [0.02, -0.01], [0, -0.03], [0, -0.05]], [[0.02, -0.03], [0.014, -0.014], [0.004, -0.016], [0, -0.04]], 8, 4, { open: true }), lit('sticks', COLORS.cyan));
    put(g, disc(0.14, [[0, -0.02], [0, -0.02], [0, -0.05]], [[0.05, 0.012], [0.01, -0.012], [0, -0.05]]), dark); // the ball under the stem
    put(g, disc(0.07, [[0, 0.08], [0, 0], [0, -0.04]], [[0.012, 0.08], [0.008, 0.02], [-0.006, -0.04]]), dark);
    put(g, disc(0.125,
      [[0.03, 0.125], [0.03, 0.125], [0.02, 0.125], [0.01, 0.125], [0, 0.125], [0, 0.125], [0.012, 0.075], [0.012, 0.075]],
      [[0.085, 0.108], [0.045, 0.114], [0.022, 0.128], [0.012, 0.13], [0.002, 0.122], [0, 0.108], [0.004, 0.085], [0.03, 0.075]]), rubber);
    put(g, disc(0.108, [[0.022, 0.132], [0.01, 0.132], [0, 0.126]], [[0.011, 0.124], [0.005, 0.1335], [0, 0.124]], 8, 4, { open: true }), lit('sticks', COLORS.cyan));
    g.userData.stick = x < 0 ? 0 : 2;
  }
  // D-pad.
  const pad = new Group();
  pad.position.set(-0.3, -0.08, 0);
  keys.add(pad);
  put(pad, slab(cross(0.165, 0.058), 0.06, 0.016, 0.014), cap);
  put(pad, slab(cross(0.182, 0.074), 0.02, 0.005), lit('dpad', COLORS.gem), 0, 0, -0.018);
  // Face keys: four of the brand's diamonds.
  [[0, 1, COLORS.gem], [1, 0, COLORS.pink], [0, -1, COLORS.cyan], [-1, 0, COLORS.violet]].forEach(([x, y, color]) => {
    const m = put(keys, slab(cut(0.1, 0.1, 0.012), 0.05, 0.018, 0.03), lit('face', color, 0.95), 0.58 + x * 0.115, 0.2 + y * 0.115, -0.01);
    m.rotation.z = Math.PI / 4;
  });
  // Centre plate, with capture and share either side of it.
  put(keys, slab(cut(0.27, 0.25, 0.05), 0.024, 0.006), dark, 0, 0.13, -0.03);
  const art = badge();
  put(keys, new PlaneGeometry(0.2, 0.2), new MeshBasicMaterial({ color: art ? '#ffffff' : COLORS.void, map: art }), 0, 0.13, -0.012);
  put(keys, slab(cut(0.1, 0.045, 0.014), 0.034, 0.01), lit('capture', COLORS.cyan), -0.22, 0.25, -0.02);
  put(keys, slab(cut(0.1, 0.045, 0.014), 0.034, 0.01), lit('share', COLORS.pink), 0.22, 0.25, -0.02);

  // Bumpers on the front half, triggers on the back one.
  for (const s of [-1, 1]) {
    put(face, slab(cut(0.36, 0.09, 0.03), 0.08, 0.025, 0.03), cap, s * 0.53, 0.53, -0.02);
    const t = put(back, block(0.28, 0.2, 0.16, 0.045, 0.06), cap, s * 0.55, 0.5, -0.09);
    t.rotation.x = -0.35;
    t.add(bars([[0, 0.104, 0, 0.24, 0.012, 0.1], [0, 0, -0.086, 0.24, 0.02, 0.012]], lit('triggers', COLORS.gem)));
  }

  // Blocky when it opens, real by the fourth row.
  const realAtRow = (at, open) => ease(clamp((at + open * 0.5 - 0.35) / 2.9));
  const layers = [...rest.keys()];
  /** Returns how far Stealth has turned the lights down, 0 to 1.
   *  real: how real it looks, if not what belongs to where you are in the list.
   *  at: which stop (0 to 5, fractions between). open: 0 whole, 1 apart. */
  function pose(at, open, time, real = realAtRow(at, open)) {
    dial.uReal.value = real;
    const i = Math.floor(clamp(at, 0, STOPS.length - 1));
    const j = Math.min(STOPS.length - 1, i + 1);
    const f = ease(clamp(at - i));
    const e = ease(open);
    layers.forEach((g) => { g.position.z = mix(rest.get(g), g.userData.z, e) + Math.sin(time * 0.9 + g.userData.z * 4) * 0.012 * e; });
    const weight = (part) => (STOPS[i].part === part ? 1 - f : 0) + (STOPS[j].part === part && j !== i ? f : 0);
    const hush = weight('seam') * e; // Stealth: everything else goes dark
    for (const [part, list] of Object.entries(lights)) {
      const w = weight(part) * e;
      for (const l of list) l.material.color.copy(l.color).multiplyScalar(part === 'seam' ? mix(l.base, 0.32, hush) : mix(l.base + w * mix(1.5, 1.1, real), 0.04, hush));
    }
    for (const g of keys.children) if (g.userData.stick !== undefined) g.rotation.set(Math.sin(time * 1.3 + g.userData.stick) * 0.22 * weight('sticks'), Math.cos(time * 1.3 + g.userData.stick) * 0.22 * weight('sticks'), 0);
    group.rotation.set(mix(STOPS[i].rx, STOPS[j].rx, f) + Math.sin(time * 0.6) * 0.03, mix(STOPS[i].ry, STOPS[j].ry, f) + Math.sin(time * 0.45) * 0.07 - (1 - e) * 2.4, 0);
    return hush;
  }

  return {
    group,
    pose,
    real: () => dial.uReal.value,
    dispose() { group.traverse((o) => { o.geometry?.dispose?.(); o.material?.map?.dispose?.(); o.material?.dispose?.(); }); },
  };
}
