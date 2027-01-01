// The game cartridge from the first and last screens: dark plastic with a lit
// seam in the game's own accent, its Steam art on the label and your question
// written under it. Modelled one unit wide, centred on the origin, facing +z.
// It starts as a blocky toy and turns into moulded plastic (see real.js).

import { CanvasTexture, Group, Mesh, PlaneGeometry, SRGBColorSpace } from 'three';
import { G_PATH, G_STROKE, DIAMOND } from '../brandMark.js';
import { vivid } from '../../utils/accent.js';
import { block, circle, corners, glow, makeDial, plate, solid } from './real.js';
import { COLORS } from './world.js';

const W = 1;
const H = 1.2;
const D = 0.15;
const LABEL = { w: 0.82, h: 0.76, y: 0.02 };
const PX = 900; // label texture width

function bodyShape() {
  const x = W / 2;
  const y = H / 2;
  const cut = 0.13; // the mark's 45° chamfer
  return [
    [-x + cut, y], [-x, y - cut], [-x, -y + 0.13], [-x + 0.1, -y + 0.13], [-x + 0.1, -y], [x - 0.1, -y],
    [x - 0.1, -y + 0.13], [x, -y + 0.13], [x, y],
  ];
}

const face = (w, h) => {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
};

/** Break text into at most `max` lines that fit, shrinking the type if needed. */
function wrap(g, text, width) {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (g.measureText(next).width <= width || !line) line = next;
    else { lines.push(line); line = word; }
  }
  lines.push(line);
  return lines;
}

function fitText(g, text, width, max, size) {
  for (let px = size; px > 30; px -= 4) {
    g.font = `800 ${px}px Tektur, sans-serif`;
    let lines = wrap(g, text, width);
    if (lines.length > max || lines.some(l => g.measureText(l).width > width)) continue;
    // Even lines: the narrowest column that needs no more of them.
    for (let w = width * 0.95; w > width * 0.3; w *= 0.95) {
      const tighter = wrap(g, text, w);
      if (tighter.length > lines.length || tighter.some(l => g.measureText(l).width > w)) break;
      lines = tighter;
    }
    return { px, lines };
  }
  return { px: 30, lines: [text.slice(0, 40)] };
}

/** Draw the front label. art: a loaded image or null. */
export function drawLabel(c, { art, line, color = COLORS.gem }) {
  const g = c.getContext('2d');
  const { width: w, height: h } = c;
  g.fillStyle = COLORS.void;
  g.fillRect(0, 0, w, h);
  const ah = Math.round(w * 0.467); // Steam's header is 460 x 215
  if (art) {
    const r = Math.max(w / art.naturalWidth, ah / art.naturalHeight);
    const sw = w / r;
    const sh = ah / r;
    g.drawImage(art, (art.naturalWidth - sw) / 2, (art.naturalHeight - sh) * 0.3, sw, sh, 0, 0, w, ah);
  } else {
    g.fillStyle = COLORS.slab;
    g.fillRect(0, 0, w, ah);
  }
  g.fillStyle = color;
  g.fillRect(0, ah, w, 10);
  const box = h - ah - 10;
  const { px, lines } = fitText(g, line, w - 96, 3, 104);
  g.fillStyle = COLORS.text;
  g.textBaseline = 'middle';
  const lead = px * 1.02;
  lines.forEach((l, i) => g.fillText(l, 48, ah + 10 + box / 2 + (i - (lines.length - 1) / 2) * lead + px * 0.04));
}

function backFace() {
  const c = face(450, 417);
  if (!c) return null;
  const g = c.getContext('2d');
  g.fillStyle = COLORS.void;
  g.fillRect(0, 0, 450, 417);
  g.save();
  g.translate(225, 208);
  g.scale(0.82, 0.82);
  g.translate(-256, -256);
  g.strokeStyle = COLORS.cyan;
  g.lineWidth = G_STROKE;
  g.stroke(new Path2D(G_PATH));
  g.translate(DIAMOND.cx, DIAMOND.cy);
  g.rotate(Math.PI / 4);
  g.fillStyle = COLORS.gem;
  g.fillRect(-DIAMOND.size / 2, -DIAMOND.size / 2, DIAMOND.size, DIAMOND.size);
  g.restore();
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
}

export function buildCartridge({ noise } = {}) {
  const dial = makeDial(noise);
  const group = new Group();
  const add = (geometry, material, x = 0, y = 0, z = 0) => {
    const m = new Mesh(geometry, material);
    m.position.set(x, y, z);
    group.add(m);
    return m;
  };
  const plastic = solid(dial, '#1b1650', { to: '#1b1c28', rough: 0.36, scale: 3.4, bump: 0.16, wear: 0.35, grid: 3, morph: true });
  const light = glow(dial, COLORS.gem, 1.5, { morph: true });
  // Two halves with the lit seam showing between them.
  const body = corners(bodyShape(), 0.035, 4);
  const t = D / 2 - 0.012;
  const half = plate(body, [
    [[0, t], [0, t], [0, t], [0, t], [0, 0], [0, 0]],
    [[0.05, t], [0.022, t - 0.003], [0.006, t - 0.014], [0, t - 0.03], [0, 0.006], [0.008, 0]],
  ]);
  add(half, plastic, 0, 0, 0.012);
  add(half, plastic, 0, 0, -0.012).rotation.y = Math.PI;
  add(plate(body, [
    [[-0.008, 0.012], [-0.008, 0], [-0.008, -0.012], [0.05, -0.012], [0.05, 0.012]],
    [[0.006, 0.011], [-0.004, 0], [0.006, -0.011], [0.05, -0.011], [0.05, 0.011]],
  ], { open: true }), light);
  const front = D / 2;

  // Grip ridges across the top, front and back.
  const ridge = block(0.62, 0.013, 0.026, 0.006);
  for (const z of [front, -front]) {
    for (let i = 0; i < 4; i++) add(ridge, i === 3 ? light : plastic, 0.03, H / 2 - 0.05 - i * 0.03, z);
  }
  // Screws, and contacts in the tongue.
  const steel = solid(dial, '#4a43a0', { to: '#b8bcc6', rough: 0.28, metal: 1, scale: 6, bump: 0.1, wear: 0.5, grid: 3, morph: true });
  const screw = plate(circle(0.02, 6, 4), [
    [[0, 0.006], [0, 0.006], [0, 0.006], [0, 0]], [[0.012, 0.001], [0.009, 0.005], [0.003, 0.005], [0, 0]],
  ]);
  for (const x of [-0.455, 0.455]) for (const z of [front, -front]) add(screw, steel, x, -H / 2 + 0.19, z).rotation.y = z < 0 ? Math.PI : 0;
  const pin = solid(dial, COLORS.gem, { to: '#e0a733', rough: 0.2, metal: 1, scale: 4, bump: 0.06, wear: 0.4, emissive: COLORS.gem, emissiveIntensity: 0.7, morph: true });
  const contact = block(0.036, 0.1, 0.008, 0.003, 0.006);
  for (let i = 0; i < 11; i++) add(contact, pin, -0.33 + i * 0.066, -H / 2 + 0.055, front);

  const c = face(PX, Math.round((PX * LABEL.h) / LABEL.w));
  const map = c && new CanvasTexture(c);
  if (map) { map.colorSpace = SRGBColorSpace; map.anisotropy = 8; }
  const print = (art, pixels) => solid(dial, '#000000', {
    to: '#0b0b0d', rough: 0.3, coat: 1, scale: 1.6, bump: 0.035, wear: 0.3, emissive: '#ffffff', emissiveIntensity: 0.9, emissiveMap: art, pixels,
  });
  const sticker = new PlaneGeometry(LABEL.w, LABEL.h);
  add(sticker, print(map, 60), 0, LABEL.y, front + 0.003);
  add(plate(corners([[-LABEL.w / 2, -LABEL.h / 2], [LABEL.w / 2, -LABEL.h / 2], [LABEL.w / 2, LABEL.h / 2], [-LABEL.w / 2, LABEL.h / 2]], 0.02, 4), [
    [[0.002, 0.005], [-0.011, 0.005], [-0.011, -0.006], [0.002, -0.006]], [[-0.002, 0.007], [-0.008, 0.007], [-0.012, -0.006], [0.002, -0.006]],
  ], { open: true }), light, 0, LABEL.y, front);
  add(sticker, print(backFace(), 0), 0, LABEL.y, -front - 0.003).rotation.y = Math.PI;

  const setColor = (hex) => {
    light.color.set(vivid(hex)).multiplyScalar(1.5);
  };
  setColor(COLORS.gem);
  return {
    group,
    /** How real it looks, 0 to 1. */
    real(v) { dial.uReal.value = v; pin.emissiveIntensity = 0.7 * (1 - v * 0.85); },
    setColor,
    setLabel(spec) {
      if (!c) return;
      drawLabel(c, spec);
      map.needsUpdate = true;
    },
    dispose() {
      group.traverse((o) => { o.geometry?.dispose?.(); o.material?.emissiveMap?.dispose?.(); o.material?.dispose?.(); });
    },
  };
}
