// The game cartridge from the first and last screens: coloured plastic in the
// game's own accent, its Steam art on the label and your question written
// under it. Modelled one unit wide, centred on the origin, facing +z.

import {
  BoxGeometry, CanvasTexture, Color, ExtrudeGeometry, Group, Mesh, MeshLambertMaterial, MeshStandardMaterial,
  PlaneGeometry, Shape, SRGBColorSpace,
} from 'three';
import { G_PATH, G_STROKE, DIAMOND } from '../brandMark.js';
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
    g.font = `800 ${px}px Archivo, sans-serif`;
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
export function drawLabel(c, { art, line }) {
  const g = c.getContext('2d');
  const { width: w, height: h } = c;
  g.fillStyle = COLORS.paper;
  g.fillRect(0, 0, w, h);
  const ah = Math.round(w * 0.467); // Steam's header is 460 x 215
  if (art) {
    const r = Math.max(w / art.naturalWidth, ah / art.naturalHeight);
    const sw = w / r;
    const sh = ah / r;
    g.drawImage(art, (art.naturalWidth - sw) / 2, (art.naturalHeight - sh) * 0.3, sw, sh, 0, 0, w, ah);
  } else {
    g.fillStyle = COLORS.sea;
    g.fillRect(0, 0, w, ah);
  }
  g.fillStyle = COLORS.ink;
  g.fillRect(0, ah, w, 10);
  const box = h - ah - 10;
  const { px, lines } = fitText(g, line, w - 96, 3, 104);
  g.fillStyle = COLORS.ink;
  g.textBaseline = 'middle';
  const lead = px * 1.02;
  lines.forEach((l, i) => g.fillText(l, 48, ah + 10 + box / 2 + (i - (lines.length - 1) / 2) * lead + px * 0.04));
}

function backFace() {
  const c = face(450, 417);
  if (!c) return null;
  const g = c.getContext('2d');
  g.fillStyle = COLORS.ink;
  g.fillRect(0, 0, 450, 417);
  g.save();
  g.translate(225, 208);
  g.scale(0.82, 0.82);
  g.translate(-256, -256);
  g.strokeStyle = COLORS.paper;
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
  const plastic = new MeshStandardMaterial({ color: COLORS.gem, roughness: 0.42, metalness: 0 });
  const dark = new MeshStandardMaterial({ color: COLORS.gem, roughness: 0.6 });
  const body = new Mesh(new ExtrudeGeometry(bodyShape(), { depth: D, bevelEnabled: true, bevelSize: 0.018, bevelThickness: 0.018, bevelSegments: 3 }), plastic);
  body.position.z = -D / 2;
  group.add(body);
  const front = D / 2 + 0.018;

  // Grip ridges across the top, front and back.
  for (const z of [front, -front]) {
    for (let i = 0; i < 4; i++) {
      const ridge = new Mesh(new BoxGeometry(0.62, 0.014, 0.014), dark);
      ridge.position.set(0.03, H / 2 - 0.055 - i * 0.03, z);
      group.add(ridge);
    }
  }
  // Contacts in the tongue.
  const pin = new MeshLambertMaterial({ color: '#8c6a16' });
  for (let i = 0; i < 11; i++) {
    const m = new Mesh(new BoxGeometry(0.036, 0.1, 0.006), pin);
    m.position.set(-0.33 + i * 0.066, -H / 2 + 0.055, front);
    group.add(m);
  }

  const c = face(PX, Math.round((PX * LABEL.h) / LABEL.w));
  const map = c && new CanvasTexture(c);
  if (map) { map.colorSpace = SRGBColorSpace; map.anisotropy = 8; }
  const label = new Mesh(new PlaneGeometry(LABEL.w, LABEL.h), new MeshStandardMaterial({ color: '#ffffff', map, roughness: 0.55 }));
  label.position.set(0, LABEL.y, front + 0.002);
  const rim = new Mesh(new PlaneGeometry(LABEL.w + 0.035, LABEL.h + 0.035), dark);
  rim.position.set(0, LABEL.y, front + 0.001);
  const back = new Mesh(new PlaneGeometry(LABEL.w, LABEL.h), new MeshStandardMaterial({ color: '#ffffff', map: backFace(), roughness: 0.6 }));
  back.position.set(0, LABEL.y, -front - 0.002);
  back.rotation.y = Math.PI;
  group.add(label, rim, back);

  const setColor = (hex) => {
    plastic.color.set(hex);
    dark.color.copy(new Color(hex)).multiplyScalar(0.62);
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
