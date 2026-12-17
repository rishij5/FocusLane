import * as THREE from 'three';
import { mulberry32 } from './noise.js';
import { HALF, CELL, RES, ROAD_HALF } from './world.js';
import { GLSL_NOISE } from './noise.js';
import { FADE } from './trees.js';

// Grass as textured cards: each card carries 20-60 painted blades, so the pasture reads as a continuous
// mat of dry grass (like real Hill Country range) instead of countable individual blades.

// ---- blade atlas: 4 tiles (short turf, medium bunch, tall bluestem with seed heads, mixed forbs) ----
let ATLAS = null;
function bladeAtlas() {
  if (ATLAS) return ATLAS;
  const TW = 256, c = document.createElement('canvas'); c.width = TW * 4; c.height = TW;
  const g = c.getContext('2d'), r = mulberry32(99);
  const blade = (x0, h, lean, w, v, curl) => {
    const N = 9, L = [], R = [];
    const cx = x0 + lean * 0.45, cy = TW - h * 0.6, ex = x0 + lean, ey = TW - h * (1 - curl * 0.25);
    for (let i = 0; i <= N; i++) {
      const t = i / N, a = (1 - t) * (1 - t), b = 2 * (1 - t) * t, d = t * t;
      const px = a * x0 + b * cx + d * ex, py = a * TW + b * cy + d * ey;
      const ww = w * (1 - t * 0.92);
      L.push([px - ww, py]); R.push([px + ww, py]);
    }
    g.beginPath(); g.moveTo(...L[0]); for (const p of L) g.lineTo(...p); for (let i = R.length - 1; i >= 0; i--) g.lineTo(...R[i]); g.closePath();
    const gr = g.createLinearGradient(0, TW, 0, TW - h);
    gr.addColorStop(0, `rgb(${v * 0.45 | 0},${v * 0.45 | 0},${v * 0.45 | 0})`); gr.addColorStop(0.5, `rgb(${v * 0.85 | 0},${v * 0.85 | 0},${v * 0.85 | 0})`); gr.addColorStop(1, `rgb(${v | 0},${v | 0},${v | 0})`);
    g.fillStyle = gr; g.fill();
  };
  const tiles = [
    { n: 220, hmin: 0.25, hmax: 0.85, w: 2.0, spread: 1.0 },  // short turf
    { n: 150, hmin: 0.4, hmax: 0.95, w: 2.2, spread: 0.7 },   // medium bunch
    { n: 110, hmin: 0.5, hmax: 1.0, w: 2.0, spread: 0.55, seed: true },  // tall bluestem
    { n: 160, hmin: 0.3, hmax: 0.85, w: 2.2, spread: 0.95, forb: true }, // mixed
  ];
  tiles.forEach((T, k) => {
    g.save(); g.translate(k * TW, 0);
    for (let i = 0; i < T.n; i++) {
      const u = (r() - 0.5) * T.spread + (r() - 0.5) * T.spread * 0.3;
      const x0 = TW * (0.5 + u * 0.5), h = TW * (T.hmin + r() * (T.hmax - T.hmin)) * (1 - Math.abs(u) * 0.5);
      const lean = (u * 0.9 + (r() - 0.5) * 0.5) * h * 0.55;
      blade(x0, h, lean, T.w * (0.7 + r() * 0.6), 150 + r() * 105, r());
      if (T.seed && r() < 0.45) { g.fillStyle = `rgb(${200 + r() * 55 | 0},${190 + r() * 50 | 0},${180 + r() * 40 | 0})`; g.beginPath(); g.ellipse(x0 + lean, TW - h, 2.2, 7, lean / h, 0, 7); g.fill(); }
    }
    if (T.forb) for (let i = 0; i < 9; i++) {   // little dried forbs / seed stalks
      const x0 = TW * (0.2 + r() * 0.6), h = TW * (0.4 + r() * 0.5);
      g.strokeStyle = 'rgb(120,110,100)'; g.lineWidth = 1.2; g.beginPath(); g.moveTo(x0, TW); g.lineTo(x0 + (r() - 0.5) * 20, TW - h); g.stroke();
      g.fillStyle = 'rgb(225,215,195)'; for (let j = 0; j < 4; j++) { g.beginPath(); g.arc(x0 + (r() - 0.5) * 14, TW - h + j * 6, 2.5, 0, 7); g.fill(); }
    }
    g.restore();
  });
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace; tex.anisotropy = 4; tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter;
  ATLAS = tex;
  return tex;
}

export function buildTurf(uniforms, ht, ct, COUNT, opt = {}) {
  const PATCH = opt.patch || 70, HS = (opt.h || 0.3).toFixed(3), WIDE = (opt.wide || 1.4).toFixed(2), INNER = (opt.inner || 0).toFixed(1);
  const PRES = (opt.presence ?? -0.5).toFixed(3), TILES = opt.tiles || [0, 1, 3], TALL = (opt.tall || 0).toFixed(3);
  // card: 3 crossed vertical quads, 2 rows each so they can bend in the wind
  const pos = [], uv = [], bl = [], idx = [];
  for (let q = 0; q < 3; q++) {
    const a = q * Math.PI / 3, b0 = pos.length / 3;
    for (let k = 0; k <= 2; k++) for (const sx of [-0.5, 0.5]) { pos.push(sx, k / 2, 0); uv.push(sx + 0.5, k / 2); bl.push(a, 0, 0, 0); }
    for (let k = 0; k < 2; k++) { const i = b0 + k * 2; idx.push(i, i + 1, i + 2, i + 1, i + 3, i + 2); }
  }
  const geo = new THREE.InstancedBufferGeometry();
  geo.setIndex(idx);
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(pos.map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setAttribute('aBlade', new THREE.Float32BufferAttribute(bl, 4));
  const rnd = mulberry32(opt.seed || 31);
  const off = new Float32Array(COUNT * 2), rr = new Float32Array(COUNT * 4);
  for (let i = 0; i < COUNT; i++) { off[i * 2] = rnd(); off[i * 2 + 1] = rnd(); for (let k = 0; k < 4; k++) rr[i * 4 + k] = rnd(); rr[i * 4 + 3] = TILES[Math.floor(rnd() * TILES.length)] + rnd() * 0.5; }
  geo.setAttribute('aOff', new THREE.InstancedBufferAttribute(off, 2));
  geo.setAttribute('aRnd', new THREE.InstancedBufferAttribute(rr, 4));
  geo.instanceCount = COUNT;
  const atlas = bladeAtlas();
  const U = {
    uHT: { value: ht }, uCT: { value: ct }, uCenter: uniforms.uCenter, uTime: uniforms.uTime, uAtlasG: { value: atlas },
    uSunDir: uniforms.uSunDir, uSunCol: uniforms.uSunCol, uHRT: uniforms.uHRT, uHM: uniforms.uHM, uRef: uniforms.uRef,
    uFrameN: FADE.uFrameN, uTemporal: FADE.uTemporal,
  };
  const key = `turf|${PATCH}|${HS}|${WIDE}|${INNER}|${PRES}|${TALL}`;
  const patch = (sh, depth) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
      uniform sampler2D uHT; uniform sampler2D uCT; uniform vec2 uCenter; uniform float uTime; uniform sampler2D uHRT; uniform mat4 uHM; uniform float uRef;
      attribute vec2 aOff; attribute vec4 aRnd; attribute vec4 aBlade;
      varying vec3 vGCol; varying vec2 vTUv; varying vec3 vGW; varying float vGD;
      ${GLSL_NOISE}
      vec3 sampleHD(vec2 w){
        vec2 g = clamp((w + ${HALF.toFixed(1)}) / ${CELL.toFixed(1)}, vec2(0.0), vec2(${(RES - 2).toFixed(1)}));
        ivec2 i = ivec2(floor(g)); vec2 f = fract(g);
        vec3 a = texelFetch(uHT, i, 0).xyz, b = texelFetch(uHT, i+ivec2(1,0), 0).xyz, c = texelFetch(uHT, i+ivec2(0,1), 0).xyz, d = texelFetch(uHT, i+ivec2(1,1), 0).xyz;
        return mix(mix(a,b,f.x), mix(c,d,f.x), f.y);
      }
      mat2 rot2(float a){ float c=cos(a), s=sin(a); return mat2(c,-s,s,c); }`)
      .replace('#include <beginnormal_vertex>', `
        vec3 objectNormal = vec3(0.0, 1.0, 0.0);`)
      .replace('#include <begin_vertex>', `
        float gAng = aRnd.z*6.2831;
        const float P = ${PATCH.toFixed(1)};
        vec2 wp = aOff * P;
        vec2 rel = mod(wp - uCenter + 0.5*P, P) - 0.5*P;
        vec2 world = uCenter + rel;
        vec3 hd = sampleHD(world);
        float dcam = length(rel);
        float rOut = mix(0.28*P, 0.48*P, aRnd.y);
        float edge = 1.0 - smoothstep(rOut - 8.0, rOut, dcam);
        float rIn = mix(${INNER} * 0.6, ${INNER} * 1.2, aRnd.x);
        edge *= ${INNER} > 0.0 ? smoothstep(rIn - 8.0, rIn, dcam) : 1.0;
        float roadMask = smoothstep(${(ROAD_HALF + 0.3).toFixed(2)}, ${(ROAD_HALF + 1.4).toFixed(2)}, hd.y) * (1.0 - smoothstep(0.15, 0.45, hd.z));
        // range grass grows in drifts: thick in swales and under the oaks' edges, thin on rocky rises
        float drift = vnoise(world*0.09)*0.6 + vnoise(world*0.4)*0.4;
        float pres = smoothstep(${PRES}, ${PRES} + 0.35, drift + (aRnd.y - 0.5)*0.35);
        float hgt = ${HS} * (0.6 + 0.7*aRnd.x) * (0.55 + 0.7*drift) * pres;
        hgt *= 1.0 + ${TALL} * smoothstep(0.55, 0.8, vnoise(world*0.05 + 3.0));      // patches of tall bunchgrass
        hgt *= mix(0.7, 1.0, smoothstep(9.0, 15.0, hd.y));                             // mowed right-of-way
        hgt *= edge * roadMask;
        float cw = hgt * ${WIDE} * (0.8 + 0.4*aRnd.y);
        float t = position.y;
        vec3 lp = vec3(position.x * cw, t * hgt, 0.0);
        lp.xz = rot2(aBlade.x + gAng) * lp.xz;
        float gust = vnoise(world*0.08 + vec2(uTime*0.35, uTime*0.12));
        float wind = sin(uTime*1.9 + world.x*0.4 + world.y*0.25)*0.2 + gust*0.8;
        lp.xz += vec2(0.9, 0.4) * (0.05 + 0.22*wind) * t*t * hgt;
        float gy = hd.x;
        { vec4 hc = uHM * vec4(world.x, 0.0, world.y, 1.0); vec2 huv = hc.xy * 0.5 + 0.5;
          if (huv.x > 0.0 && huv.x < 1.0 && huv.y > 0.0 && huv.y < 1.0) { vec4 hs = texture(uHRT, huv); float bw = 1.0 - smoothstep(0.7, 0.95, max(abs(huv.x-0.5), abs(huv.y-0.5)) * 2.0); if (hs.a > 0.5) gy = mix(gy, hs.r + uRef, bw); } }
        vec3 transformed = vec3(world.x, gy - 0.03, world.y) + lp;
        vec2 cuv = (world + ${HALF.toFixed(1)}) / ${CELL.toFixed(1)} / ${RES.toFixed(1)} + 0.5/${RES.toFixed(1)};
        vec3 g = pow(texture(uCT, cuv).rgb, vec3(2.2));
        vec3 straw = s2l(vec3(0.76,0.64,0.44)), cop = s2l(vec3(0.60,0.40,0.25)), sage = s2l(vec3(0.52,0.53,0.38));
        float kind = fract(aRnd.w * 7.31);
        vec3 tipc = mix(g, straw, 0.55);
        tipc = mix(tipc, cop, smoothstep(0.62, 0.9, kind) * 0.7);
        tipc = mix(tipc, sage, smoothstep(0.25, 0.0, kind) * 0.5);
        tipc *= 0.85 + 0.3*aRnd.y;
        vGCol = mix(mix(g, tipc, 0.4)*0.78, tipc, smoothstep(0.0, 0.6, t));
        float tile = floor(aRnd.w);
        vTUv = vec2((tile + uv.x) * 0.25, uv.y);
        vGW = transformed; vGD = dcam;`);
    const alpha = `
        vec4 bt = texture2D(uAtlasG, vTUv, -1.5);
        float aT = min(1.0, bt.a * (1.3 + vGD * 0.03));                     // keep coverage as mips blur the blades
        float thr = uTemporal > 0.5 ? fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + uFrameN) * 0.5 + 0.2 : 0.45;
        if (aT < thr) discard;`;
    const fcommon = '#include <common>\nuniform sampler2D uAtlasG; uniform float uFrameN; uniform float uTemporal; varying vec3 vGCol; varying vec2 vTUv; varying vec3 vGW; varying float vGD; uniform vec3 uSunDir; uniform vec3 uSunCol;';
    if (depth) {
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', fcommon).replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\n' + alpha);
      return;
    }
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', fcommon)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + alpha + '\n diffuseColor.rgb = vGCol * (0.78 + 0.3 * bt.r);')
      .replace('#include <opaque_fragment>', `
        vec3 Vd = normalize(vGW - cameraPosition);
        float back = pow(clamp(dot(Vd, uSunDir), 0.0, 1.0), 4.0);
        outgoingLight += diffuseColor.rgb * uSunCol * back * vTUv.y * 0.9;
        outgoingLight = min(outgoingLight, vec3(2.5));
        #include <opaque_fragment>`);
  };
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.85, side: THREE.DoubleSide });
  mat.onBeforeCompile = (sh) => patch(sh, false);
  mat.customProgramCacheKey = () => key;
  const dmat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
  dmat.onBeforeCompile = (sh) => patch(sh, true);
  dmat.customProgramCacheKey = () => key + '|d';
  const mesh = new THREE.Mesh(geo, mat);
  mesh.customDepthMaterial = dmat;
  mesh.frustumCulled = false; mesh.receiveShadow = true;
  return mesh;
}
