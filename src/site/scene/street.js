// The ground and the weather: a data grid that turns into a wet street at
// night, with the whole scene mirrored in its puddles; and the last touch on
// the picture, a camera's response instead of a screen's.

import {
  AdditiveBlending, BufferGeometry, Color, Float32BufferAttribute, HalfFloatType, LinearFilter, LinearMipmapLinearFilter,
  LineSegments, Matrix4, PerspectiveCamera, Plane, ShaderMaterial, Vector2, Vector3, Vector4, WebGLRenderTarget,
} from 'three';

export const GLOW = /* glsl */`
  const vec3 VOID = vec3(0.0024, 0.0021, 0.0103);
  vec3 dusk(float h) {
    return VOID + vec3(0.10, 0.045, 0.42) * exp(-h * 7.0) * 0.55 + vec3(1.0, 0.03, 0.32) * exp(-h * 34.0) * 0.34;
  }`;

export const streetMaterial = (dial) => new ShaderMaterial({
  uniforms: {
    ...dial, uRing: { value: 0 }, uTime: { value: 0 }, uHere: { value: new Vector3() }, uLamp: { value: new Color() },
    uMirror: { value: null }, uMirrorAt: { value: new Matrix4() }, uMirrorOn: { value: 0 },
  },
  vertexShader: 'varying vec3 vAt; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vAt = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
  fragmentShader: /* glsl */`
    varying vec3 vAt;
    uniform float uRing; uniform float uTime; uniform float uReal; uniform float uMirrorOn; uniform vec3 uHere; uniform vec3 uLamp;
    uniform sampler2D uNoise; uniform sampler2D uMirror; uniform mat4 uMirrorAt;${GLOW}
    float grid(vec2 p, float size, float px) {
      vec2 q = p / size;
      vec2 w = fwidth(q);
      vec2 d = abs(fract(q - 0.5) - 0.5) / max(w * px, vec2(1e-5));
      vec2 l = (1.0 - min(d, 1.0)) * (1.0 - smoothstep(0.25, 0.9, w));
      return max(l.x, l.y);
    }
    // Rings where drops land: one drop to a cell, each on its own clock.
    vec2 drops(vec2 p) {
      vec2 sum = vec2(0.0);
      for (int k = 0; k < 2; k++) {
        vec2 q = p * (1.1 + float(k) * 0.7) + float(k) * 7.3;
        vec2 id = floor(q);
        vec4 r = textureLod(uNoise, (id + 0.5) / 61.0, 0.0);
        float age = fract(uTime * 0.9 + r.a * 7.0);
        vec2 d = fract(q) - 0.5 - (r.rg - 0.5) * 0.5;
        float l = length(d);
        sum += normalize(d + 1e-4) * sin((l - age * 0.42) * 62.0) * smoothstep(0.07, 0.0, abs(l - age * 0.42)) * (1.0 - age);
      }
      return sum;
    }
    void main() {
      float far = length(vAt.xz - cameraPosition.xz);
      float r = length(vAt.xz);
      float near = exp(-length(vAt.xz - uHere.xz) * 0.16);
      float g = grid(vAt.xz, 2.0, 1.3);
      float G = grid(vAt.xz, 10.0, 1.9);
      vec3 lines = vec3(0.10, 0.06, 0.62) * g * 0.4 + vec3(0.02, 0.42, 0.9) * G * 0.34 + vec3(0.05, 0.7, 1.0) * g * near * 0.9;
      vec3 flat_ = VOID * 1.4 + lines;

      vec3 c = flat_;
      if (uReal > 0.001) {
        vec4 big = texture2D(uNoise, vAt.xz * 0.021);
        vec4 mid = texture2D(uNoise, vAt.xz * 0.19);
        vec4 fine = texture2D(uNoise, vAt.xz * 1.3);
        float calm = smoothstep(150.0, 20.0, far); // detail fades out before it can shimmer
        float pool = smoothstep(0.49, 0.43, big.b + (mid.b - 0.5) * 0.22);
        vec3 eye = normalize(cameraPosition - vAt);
        vec2 rough = ((mid.rg * 2.0 - 1.0) * 0.18 + (fine.rg * 2.0 - 1.0) * 0.3) * (1.0 - pool) * calm;
        vec2 lean = rough + drops(vAt.xz) * 0.05 * calm * (0.25 + pool) * smoothstep(0.5, 1.0, uReal);
        float fresnel = mix(0.035, 1.0, pow(1.0 - clamp(eye.y, 0.0, 1.0), 5.0));
        vec3 sky = dusk(max(eye.y, 0.0) + 0.02); // all a device without reflections sees in it
        vec3 seen = sky;
        if (uMirrorOn > 0.0) {
          vec4 m = uMirrorAt * vec4(vAt, 1.0);
          vec2 at = m.xy / m.w;
          // Wet tarmac smears a light towards you; a puddle holds it still.
          float blur = mix(4.2, 0.4, pool);
          vec2 off = lean * vec2(0.10, 0.22);
          seen = textureLod(uMirror, at + off, blur).rgb * 0.5
            + textureLod(uMirror, at + off + vec2(0.0, 0.018) * (1.0 - pool), blur).rgb * 0.25
            + textureLod(uMirror, at + off - vec2(0.0, 0.018) * (1.0 - pool), blur).rgb * 0.25;
          seen = mix(sky, min(seen, vec3(6.0)), uMirrorOn);
        }
        float stone = 0.35 + 0.9 * fine.b * mid.b;
        float crack = smoothstep(0.035, 0.0, abs(mid.b - 0.5)) * smoothstep(0.5, 0.62, big.b) * calm;
        vec3 ground = vec3(0.016, 0.0165, 0.021) * stone * mix(1.0, 0.3, pool) * (1.0 - crack * 0.7);
        ground += vec3(0.02, 0.022, 0.03) * pow(fine.a, 24.0) * (1.0 - pool) * calm; // grit that catches the light
        vec3 to = uHere + vec3(0.0, 1.2, 0.0) - vAt;
        float d2 = dot(to, to);
        vec3 l = to / sqrt(d2);
        vec3 n = normalize(vec3(-lean.x, 1.0, -lean.y));
        ground += uLamp * stone * max(dot(n, l), 0.0) / (1.0 + d2 * 0.5) * 0.05;
        ground += uLamp * pow(max(dot(n, normalize(l + eye)), 0.0), mix(40.0, 500.0, pool)) / (1.0 + d2 * 0.15) * mix(0.5, 5.0, pool);
        vec3 wet = ground + seen * mix(0.5, 1.0, pool) * (fresnel + mix(0.03, 0.16, pool)) * 1.2;
        // The grid stays, as light strips let into the road.
        wet += lines * mix(0.26, 0.05, pool) * (0.4 + 0.8 * fine.b);
        c = mix(flat_, wet, uReal);
      }
      float ring = uRing * 70.0;
      float wave = smoothstep(5.0, 0.0, abs(r - ring)) * (1.0 - uRing) * step(0.001, uRing);
      c += vec3(0.05, 0.8, 1.2) * wave * (0.25 + g * 2.4);
      c = mix(c, dusk(0.0) * 0.8, smoothstep(30.0, 260.0, far));
      gl_FragColor = vec4(c, 1.0);
      #include <colorspace_fragment>
    }`,
});

/** Draws the scene again from under the street, for its puddles. `size`: the picture's height in pixels. */
export function makeMirror(street, size) {
  const target = new WebGLRenderTarget(size, size, { type: HalfFloatType, generateMipmaps: true, minFilter: LinearMipmapLinearFilter, magFilter: LinearFilter });
  const eye = new PerspectiveCamera();
  const look = new Vector3();
  const plane = new Plane();
  const clip = new Vector4();
  const q = new Vector4();
  const u = street.material.uniforms;
  u.uMirror.value = target.texture;
  return {
    draw(renderer, scene, camera) {
      camera.updateMatrixWorld();
      const e = camera.matrixWorld.elements;
      eye.position.set(camera.position.x, -camera.position.y, camera.position.z);
      eye.up.set(e[4], -e[5], e[6]);
      look.set(camera.position.x - e[8], -(camera.position.y - e[9]), camera.position.z - e[10]);
      eye.lookAt(look);
      eye.updateMatrixWorld();
      eye.matrixWorldInverse.copy(eye.matrixWorld).invert();
      eye.projectionMatrix.copy(camera.projectionMatrix);
      // The view from below is a turn, not a true mirror image: left and right swap, and the caption's room with them.
      eye.projectionMatrix.elements[8] *= -1;
      u.uMirrorAt.value.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
        .multiply(eye.projectionMatrix).multiply(eye.matrixWorldInverse);
      // Cut off whatever is under the street (an oblique near plane).
      plane.set(new Vector3(0, 1, 0), 0.02).applyMatrix4(eye.matrixWorldInverse);
      clip.set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
      const p = eye.projectionMatrix.elements;
      q.set((Math.sign(clip.x) + p[8]) / p[0], (Math.sign(clip.y) + p[9]) / p[5], -1, (1 + p[10]) / p[14]);
      clip.multiplyScalar(2 / clip.dot(q));
      p[2] = clip.x; p[6] = clip.y; p[10] = clip.z + 1; p[14] = clip.w;
      street.visible = false;
      const was = renderer.getRenderTarget();
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(scene, eye);
      renderer.setRenderTarget(was);
      street.visible = true;
    },
    resize(n) { target.setSize(n, n); },
    dispose() { target.dispose(); },
  };
}

/** Rain, as thin streaks in a box around the camera. */
export function makeRain(count) {
  const pos = [];
  const tip = [];
  let seed = 3;
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < count; i++) {
    const p = [rand(), rand(), rand()];
    pos.push(...p, ...p);
    tip.push(0, 1);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('aTip', new Float32BufferAttribute(tip, 1));
  const m = new LineSegments(g, new ShaderMaterial({
    transparent: true, depthWrite: false, blending: AdditiveBlending,
    uniforms: { uTime: { value: 0 }, uOn: { value: 0 } },
    vertexShader: /* glsl */`
      attribute float aTip; uniform float uTime; varying float vFade;
      void main() {
        vec3 box = vec3(26.0, 18.0, 26.0);
        vec3 p = position * box;
        p.y -= uTime * (15.0 + position.x * 6.0);
        vec3 c = cameraPosition - box * 0.5;
        p = mod(p - c, box) + c;
        p += vec3(0.05, 0.62, 0.0) * aTip;
        vec4 v = viewMatrix * vec4(p, 1.0);
        vFade = smoothstep(1.5, 5.0, -v.z) * smoothstep(20.0, 8.0, -v.z) * (1.0 - aTip * 0.8) * step(0.0, p.y);
        gl_Position = projectionMatrix * v;
      }`,
    fragmentShader: 'varying float vFade; uniform float uOn; void main() { gl_FragColor = vec4(vec3(0.34, 0.42, 0.75) * vFade * uOn * 0.5, 1.0); }',
  }));
  m.frustumCulled = false;
  return m;
}

/** The last pass: what a camera does to light, as the scene gets real. */
export const LENS = {
  uniforms: { tDiffuse: { value: null }, uReal: { value: 0 }, uTime: { value: 0 }, uTexel: { value: new Vector2(1, 1) }, uSoft: { value: 0 } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: /* glsl */`
    varying vec2 vUv; uniform sampler2D tDiffuse; uniform float uReal; uniform float uTime; uniform float uSoft; uniform vec2 uTexel;
    vec3 tone(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
    vec3 untone(vec3 c) { return c / max(0.002, 1.0 - max(c.r, max(c.g, c.b))); }
    float luma(vec3 c) { return dot(c, vec3(0.35, 0.5, 0.15)); }
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec2 d = vUv - 0.5;
      float e = dot(d, d);
      vec3 c = texture2D(tDiffuse, vUv).rgb;
      if (uSoft > 0.5) { // smooth stepped edges, along the way they run
        vec3 m = tone(c);
        float M = sqrt(luma(m));
        float nw = sqrt(luma(tone(texture2D(tDiffuse, vUv + uTexel * vec2(-0.5, 0.5)).rgb)));
        float ne = sqrt(luma(tone(texture2D(tDiffuse, vUv + uTexel * vec2(0.5, 0.5)).rgb)));
        float sw = sqrt(luma(tone(texture2D(tDiffuse, vUv + uTexel * vec2(-0.5, -0.5)).rgb)));
        float se = sqrt(luma(tone(texture2D(tDiffuse, vUv + uTexel * vec2(0.5, -0.5)).rgb)));
        float lo = min(M, min(min(nw, ne), min(sw, se)));
        float hi = max(M, max(max(nw, ne), max(sw, se)));
        if (hi - lo > max(0.02, hi * 0.07)) {
          vec2 dir = vec2((sw + se) - (nw + ne), (ne + se) - (nw + sw));
          float k = 1.0 / (min(abs(dir.x), abs(dir.y)) + 0.01);
          dir = clamp(dir * k, -6.0, 6.0) * uTexel;
          vec3 a = 0.5 * (tone(texture2D(tDiffuse, vUv - dir * 0.167).rgb) + tone(texture2D(tDiffuse, vUv + dir * 0.167).rgb));
          vec3 b = a * 0.5 + 0.25 * (tone(texture2D(tDiffuse, vUv - dir * 0.5).rgb) + tone(texture2D(tDiffuse, vUv + dir * 0.5).rgb));
          float B = sqrt(luma(b));
          c = untone(B < lo || B > hi ? a : b);
        }
      }
      if (uReal > 0.01) { // lenses split colours a little towards the corners
        vec3 was = texture2D(tDiffuse, vUv).rgb;
        c.r += texture2D(tDiffuse, vUv + d * e * 0.006 * uReal).r - was.r;
        c.b += texture2D(tDiffuse, vUv - d * e * 0.006 * uReal).b - was.b;
        c = max(c, 0.0);
      }
      // Film holds its blacks and rolls bright light off instead of clipping it.
      vec3 k = c * 1.12;
      vec3 film = k * (k * 2.51 + 0.03) / (k * (k * 2.43 + 0.59) + 0.14);
      film = mix(film, k / (k * 0.42 + 0.78), 0.45);
      c = mix(c, film, uReal);
      c *= 1.0 - e * 0.75 * uReal;
      gl_FragColor = vec4(c, 1.0);
      #include <colorspace_fragment>
      gl_FragColor.rgb += (hash(gl_FragCoord.xy + fract(uTime) * 91.0) - 0.5) * 0.028 * uReal;
    }`,
};
