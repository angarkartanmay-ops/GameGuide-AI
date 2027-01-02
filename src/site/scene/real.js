// From blocky to real. Every solid thing in the landing's 3D layer is made
// twice over in one: a flat, blocky version and a detailed one, with one
// number between them, `real` (0 to 1), that the scroll turns.
//
//   shape     each vertex knows both places it can be (morph)
//   surface   big square texels that split into smaller ones, and then into
//             grain, scratches and wear (solid)
//   light     flat shading that turns into reflections of the city (env)
//
// Nothing is swapped, so there is no moment where one look cuts to the other.
// No files are loaded: the surface detail is one small tile of noise made here.

import {
  BackSide, BufferGeometry, Color, DataTexture, Euler, Float32BufferAttribute, LinearFilter, LinearMipmapLinearFilter,
  Matrix4, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, PlaneGeometry, PMREMGenerator,
  RepeatWrapping, RGBAFormat, Scene, ShaderMaterial, ShapeUtils, SphereGeometry, Vector2, Vector3,
} from 'three';
import { mergeGeometries, toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

export const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
export const mix = (a, b, t) => a + (b - a) * t;
export const ease = (t) => t * t * (3 - 2 * t);

/** How real the level is at scroll position p: blocky at the start, done before the last stop. */
export const realAt = (p) => ease(clamp((p - 0.05) / 0.72));

// ─── One tile of surface detail ────────────────────────────────────────────

const SIZE = 256;

/** Tiling noise. Red and green: which way the surface leans. Blue: its height. Alpha: fine grain. */
export function makeNoise() {
  let seed = 11;
  const rand = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const height = new Float32Array(SIZE * SIZE);
  for (let cells = 4, amp = 0.5; cells <= 128; cells *= 2, amp *= 0.56) {
    const grid = Float32Array.from({ length: cells * cells }, rand);
    const step = cells / SIZE;
    for (let y = 0; y < SIZE; y++) {
      const gy = y * step;
      const y0 = Math.floor(gy);
      const ty = ease(gy - y0);
      const a = y0 * cells;
      const b = ((y0 + 1) % cells) * cells;
      for (let x = 0; x < SIZE; x++) {
        const gx = x * step;
        const x0 = Math.floor(gx);
        const tx = ease(gx - x0);
        const x1 = (x0 + 1) % cells;
        height[y * SIZE + x] += amp * mix(mix(grid[a + x0], grid[a + x1], tx), mix(grid[b + x0], grid[b + x1], tx), ty);
      }
    }
  }
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of height) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  const data = new Uint8Array(SIZE * SIZE * 4);
  const at = (x, y) => height[((y + SIZE) % SIZE) * SIZE + ((x + SIZE) % SIZE)];
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const i = (y * SIZE + x) * 4;
    data[i] = 128 + clamp((at(x - 1, y) - at(x + 1, y)) * 7, -1, 1) * 127;
    data[i + 1] = 128 + clamp((at(x, y - 1) - at(x, y + 1)) * 7, -1, 1) * 127;
    data[i + 2] = ((at(x, y) - lo) / (hi - lo)) * 255;
    data[i + 3] = rand() * 255;
  }
  const t = new DataTexture(data, SIZE, SIZE, RGBAFormat);
  t.wrapS = t.wrapT = RepeatWrapping;
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

/** What every material in one scene shares: the noise and the number. */
export const makeDial = (noise = makeNoise()) => ({ uReal: { value: 0 }, uNoise: { value: noise } });

// ─── Surfaces ──────────────────────────────────────────────────────────────

const HEAD = /* glsl */`
uniform float uReal; uniform sampler2D uNoise; uniform float uScale; uniform float uBump; uniform float uWear; uniform float uWet; uniform float uGlass; uniform float uGrid; uniform float uPixels; uniform vec3 uTo; uniform vec3 uShift;
uniform mat3 normalMatrix;
varying vec3 vAt; varying vec3 vUp;
vec4 rDetail; float rPool; vec2 rUv;
float texel(float n) { n *= uGrid; return textureLod(uNoise, (floor(rUv * n) + 0.5) / n * 0.37 * uGrid, 1.0).b; }`;

// The detail is laid on from whichever side a surface faces most.
const LOOK = /* glsl */`
{
  vec3 a = abs(vUp);
  vec3 at = vAt + uShift;
  rUv = a.x > a.y && a.x > a.z ? at.zy : a.y > a.z ? at.xz : at.xy;
  diffuseColor.rgb = mix(diffuseColor.rgb, uTo, uReal);
  rDetail = texture2D(uNoise, rUv * uScale);
  // Squares that halve in size, four times over, then dissolve into grain.
  float t = clamp(uReal / 0.72, 0.0, 1.0) * 4.0;
  float n = exp2(floor(t) + 2.0);
  float blocks = mix(texel(n), texel(n * 2.0), smoothstep(0.0, 1.0, fract(t)));
  float h = mix(blocks, rDetail.b, smoothstep(0.5, 0.95, uReal));
  rPool = uWet * smoothstep(0.55, 0.9, vUp.y) * smoothstep(0.56, 0.4, texture2D(uNoise, rUv * 0.11).b) * smoothstep(0.35, 0.9, uReal);
  diffuseColor.rgb *= 1.0 + (h - 0.5) * mix(1.3, uWear, uReal);
  diffuseColor.rgb *= 1.0 - 0.45 * rPool;
}`;

/**
 * A solid surface. to, rough and metal are what it ends up as; it starts flat.
 * grid: squares per unit at the start, in fours. shift: where on the noise it
 * sits. pixels: how many squares wide its picture starts. scale: how fine the detail is. bump: how deep. wear: how uneven the colour.
 * wet: rain lies on top of it. glass: light comes through it. morph: its
 * geometry came from morph() or plate().
 */
export function solid(dial, color, { rough = 0.5, metal = 0, scale = 1, bump = 0.3, wear = 0.3, wet = 0, glass = 0, morph: morphs = false, coat = 0, to = color, grid = 1, shift = [0, 0, 0], pixels = 0, ...extra } = {}) {
  const Kind = coat ? MeshPhysicalMaterial : MeshStandardMaterial;
  const m = new Kind({ color, roughness: rough, metalness: metal, ...(coat ? { clearcoat: coat, clearcoatRoughness: 0.12 } : {}), ...extra });
  if (morphs) m.defines = { ...m.defines, REAL_SHAPE: '' };
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, dial, { uScale: { value: scale }, uBump: { value: bump }, uWear: { value: wear }, uWet: { value: wet }, uGlass: { value: glass }, uGrid: { value: grid }, uTo: { value: new Color(to) }, uShift: { value: new Vector3(...shift) }, uPixels: { value: pixels } });
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uReal; varying vec3 vAt; varying vec3 vUp;\n#ifdef REAL_SHAPE\nattribute vec3 aAt; attribute vec3 aUp;\n#endif')
      .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\n#ifdef REAL_SHAPE\nobjectNormal = normalize(mix(objectNormal, aUp, uReal));\n#endif\nvUp = objectNormal;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n#ifdef REAL_SHAPE\ntransformed = mix(transformed, aAt, uReal);\n#endif\nvAt = transformed;');
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', `#include <common>${HEAD}`)
      .replace('#include <color_fragment>', `#include <color_fragment>${LOOK}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(0.96, clamp(roughnessFactor + (rDetail.b - 0.5) * 0.5 * uWear + (rDetail.a - 0.5) * 0.06, 0.05, 1.0), uReal);\nroughnessFactor = mix(roughnessFactor, 0.045, rPool);')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor *= uReal;')
      .replace('#include <lights_physical_fragment>', '#include <lights_physical_fragment>\n#ifdef USE_CLEARCOAT\nmaterial.clearcoat *= uReal;\n#endif')
      .replace('#include <emissivemap_fragment>', /* glsl */`
#ifdef USE_EMISSIVEMAP
{
  vec2 uv = vEmissiveMapUv;
  vec4 lit = texture2D(emissiveMap, uv);
  if (uPixels > 0.0) { // the picture on it starts as big pixels too; words under it stay sharp
    vec2 n = vec2(uPixels, uPixels * 0.93);
    vec4 big = textureLod(emissiveMap, (floor(uv * n) + 0.5) / n, 2.0);
    lit = mix(lit, big, step(0.5, uv.y) * (1.0 - smoothstep(0.1, 0.8, uReal)));
  }
  totalEmissiveRadiance *= lit.rgb;
}
#endif`)
      .replace('#include <normal_fragment_maps>', /* glsl */`#include <normal_fragment_maps>
{
  vec2 lean = (rDetail.rg * 2.0 - 1.0) * uBump * uReal * (1.0 - 0.9 * rPool);
  vec3 a = abs(vUp);
  vec3 o = a.x > a.y && a.x > a.z ? vec3(0.0, lean.y, lean.x) : a.y > a.z ? vec3(lean.x, 0.0, lean.y) : vec3(lean, 0.0);
  normal = normalize(normal + normalMatrix * o);
}`)
      .replace('#include <opaque_fragment>', /* glsl */`
#ifdef ENVMAP_TYPE_PMREM
if (uGlass > 0.0) { // what you would see through it, bent, with a little fire at the edges
  vec3 eye = normalize(vViewPosition);
  vec3 inside = vec3(0.0);
  for (int i = 0; i < 3; i++) {
    vec3 r = refract(-eye, normal, 0.6 + float(i) * 0.035);
    // The far side is cut too: each facet back there sends the ray off its own way.
    vec2 q = vAt.xy + r.xy * 0.8;
    float ring = floor(length(q) * 1.6 + 0.35);
    float turn = (floor(atan(q.y, q.x) * 2.5465 + mod(ring, 2.0) * 0.5) + 0.5 - mod(ring, 2.0) * 0.5) / 2.5465;
    vec3 facet = vec3(cos(turn), sin(turn), 0.0) * (0.45 + ring * 0.3);
    r = reflect(r, normalize(normal + facet));
    inside[i] = textureLod(envMap, envMapRotation * transformDirectionByInverseViewMatrix(r, viewMatrix), roughnessToMip(0.06))[i];
  }
  float rimLight = pow(1.0 - abs(dot(eye, normal)), 2.0);
  outgoingLight = mix(outgoingLight, totalSpecular * 1.3 + diffuseColor.rgb * (0.035 + pow(inside, vec3(0.9)) * 1.5 + rimLight * 0.5) + totalEmissiveRadiance * 0.12, uGlass * uReal);
}
#endif
#include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => `real${morphs ? 1 : 0}`;
  return m;
}

// ─── Many as one ───────────────────────────────────────────────────────────

/**
 * Join parts that each belong to a tile into one mesh, so the whole path is a
 * single thing to draw. parts: [geometry, x, z, tile]. Each part keeps its own
 * middle, and crowd() moves it from there.
 */
export function join(parts) {
  return mergeGeometries(parts.map(([g, x, z, tile]) => {
    const n = g.attributes.position.count;
    const spot = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) spot.set([x, z, tile], i * 3);
    g.setAttribute('aSpot', new Float32BufferAttribute(spot, 3));
    return g;
  }));
}

/**
 * Let a material draw joined parts. move: { uTile, uStand }: uTile holds each
 * tile's colour (rgb) and height (w); uStand squashes the parts. turn: each
 * part also grows and tips over by uOpen, one number a tile. tone: it takes
 * its tile's colour.
 */
export function crowd(m, move, count, { tone = false, turn = false } = {}) {
  const before = m.onBeforeCompile;
  const key = m.customProgramCacheKey?.() ?? '';
  m.onBeforeCompile = (s, renderer) => {
    before?.call(m, s, renderer);
    Object.assign(s.uniforms, move);
    s.vertexShader = s.vertexShader
      .replace('#include <common>', `#include <common>
attribute vec3 aSpot; uniform vec4 uTile[${count}]; uniform float uStand; ${turn ? `uniform float uOpen[${count}];` : ''} ${tone ? 'varying vec3 vTone;' : ''}`)
      .replace('#include <project_vertex>', /* glsl */`{
  vec4 tile = uTile[int(aSpot.z + 0.5)];
  ${turn ? 'float c = uOpen[int(aSpot.z + 0.5)]; float a = (1.0 - c) * 1.2; transformed *= c; transformed.xy = mat2(cos(a), sin(a), -sin(a), cos(a)) * transformed.xy;' : ''}
  transformed = vec3(transformed.x + aSpot.x, transformed.y * uStand + tile.w, transformed.z + aSpot.y);
  ${tone ? 'vTone = tile.rgb;' : ''}
}
#include <project_vertex>`);
    s.vertexShader = s.vertexShader.replace('vAt = transformed;', 'vAt = transformed + vec3(aSpot.x, 0.0, aSpot.y);');
    if (tone) s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vTone;')
      .replace('#include <color_fragment>', m.isMeshStandardMaterial ? '#include <color_fragment>\ntotalEmissiveRadiance += vTone;' : '#include <color_fragment>\ndiffuseColor.rgb *= vTone;');
  };
  m.customProgramCacheKey = () => `${key}crowd${count}${tone}${turn}`;
  return m;
}

// ─── Shapes ────────────────────────────────────────────────────────────────

/** Give a blocky geometry a second, real one to turn into. Both must list the same vertices in the same order. */
export function morph(block, real, crease = 0.9) {
  const a = block.index ? block.toNonIndexed() : block;
  const b = toCreasedNormals(real.index ? real.toNonIndexed() : real, crease);
  if (a.attributes.position.count !== b.attributes.position.count) throw new Error('morph: the two shapes do not match');
  a.setAttribute('aAt', b.attributes.position);
  a.setAttribute('aUp', b.attributes.normal);
  return a;
}

/** Push an anticlockwise outline inward by d. */
function inset(points, d) {
  const n = points.length;
  return points.map(([x, y], i) => {
    const [a, b] = points[(i + n - 1) % n];
    const [c, e] = points[(i + 1) % n];
    const l1 = Math.hypot(x - a, y - b) || 1;
    const l2 = Math.hypot(c - x, e - y) || 1;
    const [ux, uy, vx, vy] = [-(y - b) / l1, (x - a) / l1, -(e - y) / l2, (c - x) / l2];
    const k = d / Math.max(0.4, 1 + ux * vx + uy * vy);
    return [x + (ux + vx) * k, y + (uy + vy) * k];
  });
}

/** A polygon as [blocky, real] outlines: square corners, and corners worn to radius r over k points. */
export function corners(points, r, k = 4) {
  const make = (radius) => (d) => {
    const p = inset(points, d);
    return p.flatMap(([x, y], i) => {
      const [a, b] = p[(i + p.length - 1) % p.length];
      const [c, e] = p[(i + 1) % p.length];
      const l1 = Math.hypot(a - x, b - y) || 1;
      const l2 = Math.hypot(c - x, e - y) || 1;
      const s = Math.min(radius, l1 * 0.45) / l1;
      const t = Math.min(radius, l2 * 0.45) / l2;
      return Array.from({ length: k }, (_, n) => {
        const f = n / (k - 1);
        const [u, v] = [(1 - f) ** 2 * s, f * f * t];
        return [x + (a - x) * u + (c - x) * v, y + (b - y) * u + (e - y) * v];
      });
    });
  };
  return [make(0), make(r)];
}

/** A polygon with few sides that turns into a circle. */
export function circle(r, sides, k = 4) {
  const n = sides * k;
  const at = (a, R) => [Math.cos(a) * R, Math.sin(a) * R];
  const step = (Math.PI * 2) / sides;
  return [
    (d) => Array.from({ length: n }, (_, i) => {
      const s = Math.floor(i / k);
      const [a, b] = [at(s * step, r - d), at((s + 1) * step, r - d)];
      return [mix(a[0], b[0], (i % k) / k), mix(a[1], b[1], (i % k) / k)];
    }),
    (d) => Array.from({ length: n }, (_, i) => at((i / n) * Math.PI * 2, r - d)),
  ];
}

/**
 * A plate cut to an outline, with a profile round its edge: [inset, z] from the
 * front face to the back. Outline and profile each come twice, blocky and real.
 * open: a band with no faces, for a seam.
 */
export function plate([shapeA, shapeB], [profileA, profileB], { open = false, crease = 0.9 } = {}) {
  const top = shapeB(profileB[0][0]);
  const faces = open ? [] : ShapeUtils.triangulateShape(top.map(([x, y]) => new Vector2(x, y)), []);
  const n = top.length;
  const build = (shape, profile) => {
    const rings = profile.map(([d, z]) => shape(d).map(([x, y]) => [x, y, z]));
    const pos = [];
    for (const [a, b, c] of faces) pos.push(...rings[0][a], ...rings[0][b], ...rings[0][c]);
    for (let r = 0; r < rings.length - (open ? 0 : 1); r++) {
      const s = (r + 1) % rings.length;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        pos.push(...rings[r][i], ...rings[s][i], ...rings[s][j], ...rings[r][i], ...rings[s][j], ...rings[r][j]);
      }
    }
    const last = rings[rings.length - 1];
    for (const [a, b, c] of faces) pos.push(...last[c], ...last[b], ...last[a]);
    const g = new BufferGeometry();
    g.setAttribute('position', new Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    return g;
  };
  return morph(build(shapeA, profileA), build(shapeB, profileB), crease);
}

/** The usual profile: square edges that wear round. Front at z = d/2. */
export const edge = (d, r) => {
  const h = d / 2;
  const q = Math.min(r, h * 0.9);
  return [
    [[0, h], [0, h], [0, h], [0, -h], [0, -h], [0, -h]],
    [[q, h], [q * 0.3, h - q * 0.3], [0, h - q], [0, -h + q], [q * 0.3, -h + q * 0.3], [q, -h]],
  ];
};

const rect = (w, h) => [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];
/** A box whose edges wear round. */
export const block = (w, h, d, r = 0.04, round = r) => plate(corners(rect(w, h), round, 3), edge(d, r));

/** Lay a morphing geometry another way up; both its shapes go together. */
export function turned(g, x = 0, y = 0, z = 0) {
  const m = new Matrix4().makeRotationFromEuler(new Euler(x, y, z));
  g.applyMatrix4(m);
  g.attributes.aAt.applyMatrix4(m);
  g.attributes.aUp.transformDirection(m);
  return g;
}

/** A light with a shape. It starts as a flat colour; in the end it is a tube, white-hot down the middle. */
export function glow(dial, color, power = 1.7, { morph: morphs = false, ...extra } = {}) {
  const m = new MeshBasicMaterial({ color: new Color(color).multiplyScalar(power), ...extra });
  if (morphs) m.defines = { REAL_SHAPE: '' };
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, dial);
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uReal; varying vec3 vN; varying vec3 vEye;\n#ifdef REAL_SHAPE\nattribute vec3 aAt; attribute vec3 aUp;\n#endif')
      .replace('#include <begin_vertex>', /* glsl */`#include <begin_vertex>
vec3 up = normal;
#ifdef REAL_SHAPE
transformed = mix(transformed, aAt, uReal);
up = mix(normal, aUp, uReal);
#endif
#ifdef USE_INSTANCING
up = mat3(instanceMatrix) * up;
#endif
vN = normalMatrix * up;`)
      .replace('#include <project_vertex>', '#include <project_vertex>\nvEye = -mvPosition.xyz;');
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uReal; varying vec3 vN; varying vec3 vEye;')
      .replace('#include <opaque_fragment>', /* glsl */`
float face = abs(dot(normalize(vN + 1e-5), normalize(vEye)));
float heat = dot(outgoingLight, vec3(0.3, 0.5, 0.2));
outgoingLight = mix(outgoingLight, outgoingLight * (0.45 + 0.75 * face) + vec3(heat) * 0.55 * pow(face, 4.0), uReal);
#include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => `glow${morphs ? 1 : 0}`;
  return m;
}

// ─── What the surfaces reflect ─────────────────────────────────────────────

/** A small studio of the same night: signs to either side, a soft light overhead, the glow low down. */
export function makeEnvironment(renderer, colors) {
  const room = new Scene();
  room.add(new Mesh(new SphereGeometry(50, 24, 16), new ShaderMaterial({
    side: BackSide,
    vertexShader: 'varying vec3 v; void main() { v = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec3 v; void main() { float h = normalize(v).y;
      vec3 c = vec3(0.012, 0.010, 0.045) + vec3(0.10, 0.05, 0.42) * exp(-abs(h) * 6.0) * 0.8 + vec3(1.0, 0.03, 0.32) * exp(-abs(h) * 22.0) * 0.5;
      gl_FragColor = vec4(h < 0.0 ? c * 0.35 : c, 1.0); }`,
  })));
  const panel = (color, power, w, h, x, y, z) => {
    const m = new Mesh(new PlaneGeometry(w, h), new MeshBasicMaterial({ color: new Color(color).multiplyScalar(power) }));
    m.position.set(x, y, z);
    m.lookAt(0, 0, 0);
    room.add(m);
  };
  panel('#eaf0ff', 5, 16, 5, -4, 20, 9);
  panel('#cfd8ff', 2.2, 6, 16, -17, 9, 14);
  panel(colors.cyan, 7, 3, 18, -22, 4, -6);
  panel(colors.cyan, 4, 14, 1.2, -8, 3, 22);
  panel(colors.pink, 8, 3, 20, 22, 5, -3);
  panel(colors.pink, 5, 12, 1.2, 12, 8, -20);
  panel(colors.gem, 4, 4, 4, 15, 12, 15);
  for (let i = 0; i < 26; i++) { // windows
    const a = i * 2.4;
    panel(i % 5 ? '#ffd9a0' : colors.cyan, 3, 0.7, 0.5, Math.cos(a) * 30, 1 + (i * 7) % 11, Math.sin(a) * 30);
  }
  const pmrem = new PMREMGenerator(renderer);
  const target = pmrem.fromScene(room, 0.015);
  pmrem.dispose();
  room.traverse((o) => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
  return target;
}
