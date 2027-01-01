// The game cartridge from the first and last screens: dark plastic with a lit
// seam in the game's own accent, its Steam art on the label and your question
// written under it. Modelled one unit wide, centred on the origin, facing +z.

import {
  BoxGeometry, CanvasTexture, ExtrudeGeometry, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial,
  PlaneGeometry, Shape, SRGBColorSpace,
} from 'three';
import { G_PATH, G_STROKE, DIAMOND } from '../brandMark.js';
import { vivid } from '../../utils/accent.js';
import { COLORS, neon } from './world.js';

const W = 1;
const H = 1.2;
const D = 0.15;
const LABEL = { w: 0.82, h: 0.76, y: 0.02 };
const PX = 900; // label texture width

function bodyShape() {
  const x = W / 2;
  const y = H / 2;
  const cut = 0.13; // the mark's 45° chamfer
  const s = new Shape();
  s.moveTo(-x + cut, y).lineTo(x - 0.03, y).lineTo(x, y - 0.03)
    .lineTo(x, -y + 0.13).lineTo(x - 0.1, -y + 0.13).lineTo(x - 0.1, -y)
    .lineTo(-x + 0.1, -y).lineTo(-x + 0.1, -y + 0.13).lineTo(-x, -y + 0.13)
    .lineTo(-x, y - cut).closePath();
  return s;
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

export function buildCartridge() {
  const group = new Group();
  const plastic = new MeshStandardMaterial({ color: '#1b1650', roughness: 0.34, metalness: 0.25 });
  const light = neon(COLORS.gem);
  // Two halves with the lit seam showing between them.
  const half = new ExtrudeGeometry(bodyShape(), { depth: D / 2 - 0.016, bevelEnabled: true, bevelSize: 0.018, bevelThickness: 0.014, bevelSegments: 3 });
  for (const z of [0.022, -D / 2 - 0.004]) {
    const m = new Mesh(half, plastic);
    m.position.z = z;
    group.add(m);
  }
  const seam = new Mesh(new ExtrudeGeometry(bodyShape(), { depth: 0.02, bevelEnabled: true, bevelSize: 0.024, bevelThickness: 0.004, bevelSegments: 1 }), light);
  seam.position.z = -0.01;
  group.add(seam);
  const front = D / 2 + 0.022;

  // Grip ridges across the top, front and back.
  for (const z of [front, -front]) {
    for (let i = 0; i < 4; i++) {
      const ridge = new Mesh(new BoxGeometry(0.62, 0.012, 0.014), i === 3 ? light : plastic);
      ridge.position.set(0.03, H / 2 - 0.055 - i * 0.03, z);
      group.add(ridge);
    }
  }
  // Contacts in the tongue.
  const pin = neon(COLORS.gem, 0.8);
  for (let i = 0; i < 11; i++) {
    const m = new Mesh(new BoxGeometry(0.036, 0.1, 0.006), pin);
    m.position.set(-0.33 + i * 0.066, -H / 2 + 0.055, front);
    group.add(m);
  }

  const c = face(PX, Math.round((PX * LABEL.h) / LABEL.w));
  const map = c && new CanvasTexture(c);
  if (map) { map.colorSpace = SRGBColorSpace; map.anisotropy = 8; }
  const label = new Mesh(new PlaneGeometry(LABEL.w, LABEL.h), new MeshBasicMaterial({ color: '#f2f2f2', map }));
  label.position.set(0, LABEL.y, front + 0.002);
  const rim = new Mesh(new PlaneGeometry(LABEL.w + 0.022, LABEL.h + 0.022), light);
  rim.position.set(0, LABEL.y, front + 0.001);
  const back = new Mesh(new PlaneGeometry(LABEL.w, LABEL.h), new MeshBasicMaterial({ color: '#ffffff', map: backFace() }));
  back.position.set(0, LABEL.y, -front - 0.002);
  back.rotation.y = Math.PI;
  group.add(label, rim, back);

  const setColor = (hex) => {
    light.color.set(vivid(hex)).multiplyScalar(1.5);
  };
  setColor(COLORS.gem);
  return {
    group,
    setColor,
    setLabel(spec) {
      if (!c) return;
      drawLabel(c, spec);
      map.needsUpdate = true;
    },
    dispose() {
      group.traverse((o) => { o.geometry?.dispose?.(); o.material?.map?.dispose?.(); o.material?.dispose?.(); });
    },
  };
}
