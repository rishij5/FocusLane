import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { mulberry32, n2, smooth } from './noise.js';
import { HALF, CELL, RES, ROAD_HALF, road, roadAt, heightAt, distAt, groveDensity, DS, shaped } from './world.js';
const surf = (s, off) => shaped(s.x + s.rx * off, s.z + s.rz * off, Math.abs(off), s.y - 0.3);
import { GLSL_NOISE } from './noise.js';
import { ENV } from './weather.js';

const rnd = mulberry32(42);

function prep(g, color, aoTop) {
  g = g.index ? g.toNonIndexed() : g;
  g.deleteAttribute('uv');
  const p = g.attributes.position, cols = new Float32Array(p.count * 3), c = new THREE.Color(color);
  for (let i = 0; i < p.count; i++) {
    const k = aoTop ? THREE.MathUtils.clamp(0.45 + 0.6 * (p.getY(i) / aoTop), 0.4, 1.12) : 1;
    cols[i * 3] = c.r * k; cols[i * 3 + 1] = c.g * k; cols[i * 3 + 2] = c.b * k;
  }
  g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  return g;
}

// rounded "cloud" normals give soft stylized foliage lighting
function blobNormals(g, cx, cy, cz, sy = 1) {
  const p = g.attributes.position, n = g.attributes.normal;
  for (let i = 0; i < p.count; i++) {
    const v = new THREE.Vector3(p.getX(i) - cx, (p.getY(i) - cy) / sy, p.getZ(i) - cz).normalize();
    const o = new THREE.Vector3(n.getX(i), n.getY(i), n.getZ(i));
    v.lerp(o, 0.25).normalize();
    n.setXYZ(i, v.x, v.y, v.z);
  }
}

function jitter(g, amt, r) {
  const p = g.attributes.position;
  const map = new Map();
  for (let i = 0; i < p.count; i++) {
    const key = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
    if (!map.has(key)) map.set(key, [(r() - 0.5) * amt, (r() - 0.5) * amt, (r() - 0.5) * amt]);
    const d = map.get(key);
    p.setXYZ(i, p.getX(i) + d[0], p.getY(i) + d[1], p.getZ(i) + d[2]);
  }
}

function liveOak(seed) {
  const r = mulberry32(seed), parts = [];
  const trunk = new THREE.CylinderGeometry(0.28, 0.45, 3.2, 7, 1);
  trunk.translate(0, 1.6, 0); trunk.rotateZ(0.08);
  parts.push(prep(trunk, '#4a3a2c'));
  for (let b = 0; b < 3; b++) {
    const limb = new THREE.CylinderGeometry(0.12, 0.22, 3.2, 5);
    limb.translate(0, 1.6, 0); limb.rotateZ(0.9 + r() * 0.4); limb.rotateY(b * 2.1 + r());
    limb.translate(0, 2.6, 0);
    parts.push(prep(limb, '#4a3a2c'));
  }
  const foliage = [];
  const W = 4.2 + r() * 1.6, cy = 5.0;
  for (let i = 0; i < 11; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * W * 0.8;
    const s = 1.6 + r() * 1.4;
    const ico = new THREE.IcosahedronGeometry(s, 1);
    ico.scale(1, 0.62, 1);
    jitter(ico, 0.45, r);
    ico.translate(Math.cos(a) * d, cy + (r() - 0.3) * 1.3 - d * 0.12, Math.sin(a) * d);
    foliage.push(ico);
  }
  let fol = mergeGeometries(foliage.map(g => { g.deleteAttribute('uv'); return g; }));
  fol.computeVertexNormals();
  blobNormals(fol, 0, cy - 1.5, 0, 0.7);
  fol = prep(fol, '#5b6b2e', 7.2);
  parts.push(fol);
  return mergeGeometries(parts);
}

function juniper(seed) {
  const r = mulberry32(seed), parts = [];
  const trunk = new THREE.CylinderGeometry(0.12, 0.2, 1.2, 5); trunk.translate(0, 0.6, 0);
  parts.push(prep(trunk, '#4f3b2a'));
  const fol = [];
  const h = 4 + r() * 2.5;
  for (let i = 0; i < 4; i++) {
    const rad = (1.5 - i * 0.28) * (0.9 + r() * 0.3), hh = h * (0.55 - i * 0.06);
    const c = new THREE.ConeGeometry(rad, hh, 7, 2);
    jitter(c, 0.35, r);
    c.translate((r() - 0.5) * 0.4, 0.8 + i * h * 0.2 + hh / 2, (r() - 0.5) * 0.4);
    fol.push(c);
  }
  let f = mergeGeometries(fol.map(g => { g.deleteAttribute('uv'); return g.toNonIndexed(); }));
  f.computeVertexNormals();
  blobNormals(f, 0, h * 0.45, 0, 1.6);
  f = prep(f, '#33452a', h + 1);
  parts.push(f);
  return mergeGeometries(parts);
}

function windHook(mat, uniforms, amt) {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uniforms.uTime;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vec3 ip = vec3(0.0);
        #ifdef USE_INSTANCING
          ip = instanceMatrix[3].xyz;
        #endif
        float sw = sin(uTime*1.1 + ip.x*0.05 + ip.z*0.07)*0.6 + sin(uTime*2.7 + ip.x*0.13 + position.y)*0.25;
        float k = max(position.y - 2.0, 0.0) * ${amt.toFixed(3)};
        transformed.x += sw * k; transformed.z += sw * k * 0.6;`);
  };
}

export function buildTrees(uniforms) {
  const types = [
    { geos: [liveOak(1), liveOak(2), liveOak(3)], mat: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 }), list: [] },
    { geos: [juniper(7), juniper(8)], mat: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 }), list: [] },
  ];
  windHook(types[0].mat, uniforms, 0.018);
  windHook(types[1].mat, uniforms, 0.012);
  const TILE = 500, NT = (2 * HALF) / TILE;
  let count = 0;
  for (let i = 0; i < 260000 && count < 16000; i++) {
    const x = (rnd() * 2 - 1) * (HALF - 20), z = (rnd() * 2 - 1) * (HALF - 20);
    const d = distAt(x, z);
    if (d < 12) continue;
    const g = groveDensity(x, z);
    const scatter = 0.035;
    if (rnd() > g * 0.55 + scatter) continue;
    const t = rnd() < 0.6 - 0.25 * smooth(-0.3, 0.6, n2(x / 700, z / 700)) ? 0 : 1;
    const v = Math.floor(rnd() * types[t].geos.length);
    const s = (t === 0 ? 0.75 : 0.7) + rnd() * 0.6;
    const y = heightAt(x, z) - 0.15;
    const tile = Math.min(NT - 1, Math.floor((x + HALF) / TILE)) + NT * Math.min(NT - 1, Math.floor((z + HALF) / TILE));
    types[t].list.push({ x, y, z, s, rot: rnd() * Math.PI * 2, v, tile });
    count++;
  }
  const group = new THREE.Group();
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), c = new THREE.Color();
  for (const T of types) {
    T.geos.forEach((geo, vi) => {
      const byTile = new Map();
      for (const it of T.list) if (it.v === vi) { if (!byTile.has(it.tile)) byTile.set(it.tile, []); byTile.get(it.tile).push(it); }
      for (const arr of byTile.values()) {
        const im = new THREE.InstancedMesh(geo, T.mat, arr.length);
        arr.forEach((it, k) => {
          q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), it.rot);
          m4.compose(new THREE.Vector3(it.x, it.y, it.z), q, new THREE.Vector3(it.s, it.s * (0.9 + rnd() * 0.25), it.s));
          im.setMatrixAt(k, m4);
          const h = 0.85 + rnd() * 0.3;
          c.setRGB(h * (0.95 + rnd() * 0.1), h, h * (0.9 + rnd() * 0.15));
          im.setColorAt(k, c);
        });
        im.castShadow = true; im.receiveShadow = true;
        im.computeBoundingSphere();
        group.add(im);
      }
    });
  }
  return group;
}

// ---------- GPU grass + wildflowers ----------
export function buildGrass(uniforms, ht, ct, COUNT = 220000, opt = {}) {
  const PATCH = opt.patch || 80, HS = (opt.h || 1).toFixed(3), PRES = (opt.presence || 0.2).toFixed(3), INNER = (opt.inner || 0).toFixed(1), WIDE = (opt.wide || 1).toFixed(2), BROOM = opt.noBroom ? '0.0' : '0.05';
  // one bunchgrass tuft = 11 curved blades fanning out from a crown
  const BL = opt.blades || 8, SEG = opt.tall ? 4 : 3, pos = [], bl = [], idx = [], rt = mulberry32(5);
  for (let b = 0; b < BL; b++) {
    const ang = (b / BL) * Math.PI * 2 + rt() * 0.5, lean = 0.15 + rt() * 0.55, hs = 0.6 + rt() * 0.5, curl = rt();
    const base0 = pos.length / 3;
    for (let k = 0; k <= SEG; k++) { const t = k / SEG; for (const sx of [-0.5, 0.5]) { pos.push(sx, t, 0); bl.push(ang, lean, hs, curl); } }
    for (let k = 0; k < SEG; k++) { const a = base0 + k * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  }
  const geo = new THREE.InstancedBufferGeometry();
  geo.setIndex(idx);
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(new Array(pos.length).fill(0).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(new Array(pos.length / 3 * 2).fill(0), 2));
  geo.setAttribute('aBlade', new THREE.Float32BufferAttribute(bl, 4));
  const off = new Float32Array(COUNT * 2), rr = new Float32Array(COUNT * 4);
  for (let i = 0; i < COUNT; i++) { off[i * 2] = rnd(); off[i * 2 + 1] = rnd(); for (let k = 0; k < 4; k++) rr[i * 4 + k] = rnd(); }
  geo.setAttribute('aOff', new THREE.InstancedBufferAttribute(off, 2));
  geo.setAttribute('aRnd', new THREE.InstancedBufferAttribute(rr, 4));
  geo.instanceCount = COUNT;
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.8, side: THREE.DoubleSide });
  const U = {
    uHT: { value: ht }, uCT: { value: ct }, uCenter: uniforms.uCenter, uTime: uniforms.uTime,
    uSunDir: uniforms.uSunDir, uSunCol: uniforms.uSunCol, uHRT: uniforms.uHRT, uHM: uniforms.uHM, uRef: uniforms.uRef, uFwd: uniforms.uFwd,
    uGust: ENV.uGust, uGrassTint: ENV.uGrassTint, uGreen: ENV.uGreen,
  };
  mat.customProgramCacheKey = () => `grass|${PATCH}|${HS}|${PRES}|${INNER}|${WIDE}|${BROOM}|${opt.tall ? 1 : 0}|${BL}|${opt.flower ? 1 : 0}`;
  const grassPatch = (sh, depth) => {
    Object.assign(sh.uniforms, U);
    const common = `
      uniform sampler2D uHT; uniform sampler2D uCT; uniform vec2 uCenter; uniform float uTime; uniform sampler2D uHRT; uniform mat4 uHM; uniform float uRef; uniform vec2 uFwd; uniform float uGust; uniform vec3 uGrassTint; uniform float uGreen;
      attribute vec2 aOff; attribute vec4 aRnd; attribute vec4 aBlade;
      varying vec3 vGCol; varying float vTip; varying vec3 vGW;
      ${GLSL_NOISE}
      vec3 sampleHD(vec2 w){
        vec2 g = (w + ${HALF.toFixed(1)}) / ${CELL.toFixed(1)};
        g = clamp(g, vec2(0.0), vec2(${(RES - 2).toFixed(1)}));
        ivec2 i = ivec2(floor(g)); vec2 f = fract(g);
        vec3 a = texelFetch(uHT, i, 0).xyz, b = texelFetch(uHT, i+ivec2(1,0), 0).xyz;
        vec3 c = texelFetch(uHT, i+ivec2(0,1), 0).xyz, d = texelFetch(uHT, i+ivec2(1,1), 0).xyz;
        return mix(mix(a,b,f.x), mix(c,d,f.x), f.y);
      }
      mat2 rot2(float a){ float c=cos(a), s=sin(a); return mat2(c,-s,s,c); }`;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + common)
      .replace('#include <beginnormal_vertex>', depth ? '#include <beginnormal_vertex>' : `
        float gAng = aRnd.z*6.2831;
        vec3 objectNormal = normalize(vec3(sin(gAng)*0.35, 1.0, cos(gAng)*0.35));`)
      .replace('#include <begin_vertex>', (depth ? 'float gAng = aRnd.z*6.2831;' : '') + `
        const float P = ${PATCH.toFixed(1)};
        vec2 wp = aOff * P;
        vec2 pc = uCenter;                               // patch is fixed in the world; it only wraps far out where blades have faded
        vec2 rel = mod(wp - pc + 0.5*P, P) - 0.5*P;
        vec2 world = pc + rel;
        vec3 hd = sampleHD(world);
        float dcam = distance(world, uCenter);
        // stochastic thinning by distance: blades drop out one by one, so there is never a visible edge
        float rOut = mix(0.2*P, 0.47*P, aRnd.y);                 // each blade has its own fade distance
        float keepOut = 1.0 - smoothstep(rOut - 6.0, rOut, dcam);  // and shrinks smoothly over 6 m
        float rIn = mix(${INNER} * 0.55, ${INNER} * 1.25, aRnd.x);
        float keepIn = ${INNER} > 0.0 ? smoothstep(rIn - 6.0, rIn, dcam) : 1.0;
        float edge = keepOut * keepIn;
        float roadMask = smoothstep(${(ROAD_HALF + 0.4).toFixed(2)}, ${(ROAD_HALF + 1.8).toFixed(2)}, hd.y) * (1.0 - smoothstep(0.15, 0.45, hd.z));
        float clump = smoothstep(0.25, 0.75, vnoise(world*0.7)) * 0.7 + vnoise(world*0.15)*0.45;
        float broomField = smoothstep(0.55, 0.85, vnoise(world*0.03 + 7.0));
        bool broom = aRnd.w < broomField*${BROOM};              // snakeweed / broomweed: yellow fall tufts
        bool copper = !broom && aRnd.w > 0.55;              // little bluestem turns copper in winter
        float presence = smoothstep(${PRES}, ${PRES} + 0.25, clump + (aRnd.y-0.5)*0.5);
        float hgt = (0.42 + 0.5*aRnd.x) * (0.6 + 0.6*clump) * presence * ${HS};
        if (broom) hgt = 0.35 + 0.2*aRnd.x;
        ${opt.tall ? `
        // tall unmowed grass: thick along the fence line, in patches on the back slope, drifts in the open
        float fenceBand = smoothstep(14.0, 15.8, hd.y) * (1.0 - smoothstep(18.5, 21.0, hd.y));
        float bank = smoothstep(${(ROAD_HALF + 1.8).toFixed(2)}, ${(ROAD_HALF + 3.5).toFixed(2)}, hd.y) * (1.0 - smoothstep(13.0, 15.0, hd.y)) * smoothstep(0.45, 0.65, vnoise(world*0.06 + 4.0));
        float drift = smoothstep(0.62, 0.8, vnoise(world*0.025 - 2.0)) * smoothstep(20.0, 26.0, hd.y);
        float tallMask = max(max(fenceBand * (0.75 + 0.25*vnoise(world*0.3)), bank), drift);
        hgt *= tallMask * (0.75 + 0.5*vnoise(world*0.5));
        presence *= step(0.05, tallMask);` : `
        hgt *= mix(0.4, 1.0, smoothstep(9.0, 15.0, hd.y));   // mowed right-of-way`}
        hgt *= edge * roadMask;
        float t = position.y;
        float bh = hgt * aBlade.z;
        float wid = broom ? 0.06*(1.0 - t*0.5) : (0.022 + 0.016*aRnd.y)*(1.0 - t*0.85)*${WIDE};
        vec3 lp = vec3(position.x * wid, t*bh, 0.0);
        float gust = vnoise(world*0.08 + vec2(uTime*0.35, uTime*0.12));
        float wind = (sin(uTime*2.1 + world.x*0.4 + world.y*0.25)*0.25 + gust*0.9) * (0.4 + uGust*1.3);
        lp.z += 0.03 + aBlade.y * t * bh * 0.7 + aBlade.w * t*t*bh*0.35;   // fan out + droop
        lp.y -= aBlade.w * t*t*bh*0.25;
        lp.xz = rot2(aBlade.x + gAng) * lp.xz;
        lp.xz += vec2(0.9, 0.4) * (0.1 + 0.3*wind) * t*t * bh;
        float gy = hd.x;
        { vec4 hc = uHM * vec4(world.x, 0.0, world.y, 1.0); vec2 huv = hc.xy * 0.5 + 0.5;
          if (huv.x > 0.0 && huv.x < 1.0 && huv.y > 0.0 && huv.y < 1.0) { vec4 hs = texture(uHRT, huv); float bw = 1.0 - smoothstep(0.7, 0.95, max(abs(huv.x-0.5), abs(huv.y-0.5)) * 2.0); if (hs.a > 0.5) gy = mix(gy, hs.r + uRef, bw); } }
        vec3 transformed = vec3(world.x, gy, world.y) + lp;
        vec2 cuv = (world + ${HALF.toFixed(1)}) / ${CELL.toFixed(1)} / ${RES.toFixed(1)} + 0.5/${RES.toFixed(1)};
        vec3 g = pow(texture(uCT, cuv).rgb, vec3(2.2));
        vec3 straw = s2l(vec3(0.74,0.62,0.42)), cop = s2l(vec3(0.62,0.40,0.24));
        vec3 tipc = mix(mix(g, straw, ${opt.tall ? '0.85' : '0.6'}), cop, copper ? ${opt.tall ? '0.35' : '0.65'} : 0.0) * (1.0 + 0.35*aRnd.y);
        vec3 col = mix(g*0.55, tipc, smoothstep(0.0,0.6,t));
        if (broom) col = t > 0.6 ? s2l(vec3(0.86,0.72,0.16)) : s2l(vec3(0.36,0.40,0.22));
        col *= uGrassTint;
        col = mix(col, vec3(dot(col, vec3(0.3,0.59,0.11))) * vec3(0.62, 1.05, 0.42) * 1.1, uGreen * (0.35 + 0.5 * (1.0 - t)));
        ${opt.flower ? `
        // bluebonnets: a blue-violet raceme with a white tip on a green stalk
        col = t > 0.45 ? mix(s2l(vec3(0.20,0.26,0.62)), s2l(vec3(0.92,0.92,0.95)), smoothstep(0.85, 0.95, t)) : s2l(vec3(0.33,0.42,0.25));` : ''}
        vGCol = col; vTip = t; vGW = transformed;`);
    if (depth) return;
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGCol; varying float vTip; varying vec3 vGW; uniform vec3 uSunDir; uniform vec3 uSunCol;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = vGCol;')
      .replace('#include <opaque_fragment>', `
        vec3 Vd = normalize(vGW - cameraPosition);
        float back = pow(clamp(dot(Vd, uSunDir), 0.0, 1.0), 4.0);
        outgoingLight += vGCol * uSunCol * back * vTip * 0.9;
        outgoingLight = min(outgoingLight, vec3(2.5));
        #include <opaque_fragment>`);
  };
  mat.onBeforeCompile = (sh) => grassPatch(sh, false);
  const dmat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
  dmat.onBeforeCompile = (sh) => grassPatch(sh, true);
  dmat.customProgramCacheKey = () => `grassD|${PATCH}|${HS}|${PRES}|${INNER}|${WIDE}|${BROOM}|${opt.tall ? 1 : 0}|${BL}|${opt.flower ? 1 : 0}`;
  const mesh = new THREE.Mesh(geo, mat);
  mesh.customDepthMaterial = dmat;
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  return mesh;
}

// ---------- roadside furniture ----------
export function buildRoadside(uniforms, gates = []) {
  const group = new THREE.Group();
  const s = {};
  const { len } = road;
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);

  // ranch fence (cedar posts + barbed wire)
  const postGeo = new THREE.CylinderGeometry(0.06, 0.08, 1.4, 5); postGeo.translate(0, 0.7, 0);
  const posts = [], wires = [];
  for (const side of [-1, 1]) {
    const OFF = 17 * side;
    let prev = null;
    for (let d = 0; d < len; d += 4) {
      // gaps in the fence where ranch gates/cattle guards go
      if (gates.some((g) => g.side === side && Math.abs(((d - g.s) % len + len * 1.5) % len - len / 2) < 3.2)) { prev = null; continue; }
      roadAt(d, s);
      const x = s.x + s.rx * OFF, z = s.z + s.rz * OFF, y = surf(s, OFF);
      posts.push([x, y, z]);
      if (prev) for (const hh of [0.55, 0.9, 1.25]) wires.push(prev[0], prev[1] + hh, prev[2], x, y + hh, z);
      prev = [x, y, z];
    }
  }
  const postMesh = new THREE.InstancedMesh(postGeo, new THREE.MeshStandardMaterial({ color: 0x6b5a48, roughness: 1 }), posts.length);
  posts.forEach((p, i) => { q.setFromAxisAngle(up, i); m4.compose(new THREE.Vector3(...p), q, new THREE.Vector3(1, 0.9 + (i % 7) * 0.03, 1)); postMesh.setMatrixAt(i, m4); });
  postMesh.castShadow = true;
  group.add(postMesh);
  const wg = new THREE.BufferGeometry(); wg.setAttribute('position', new THREE.Float32BufferAttribute(wires, 3));
  group.add(new THREE.LineSegments(wg, new THREE.LineBasicMaterial({ color: 0x3a3a38, transparent: true, opacity: 0.55 })));

  // power line (wooden poles + sagging wires) on the right
  const poleGeo = mergeGeometries([
    (() => { const g = new THREE.CylinderGeometry(0.13, 0.17, 10, 6); g.translate(0, 5, 0); g.deleteAttribute('uv'); return g.toNonIndexed(); })(),
    (() => { const g = new THREE.BoxGeometry(2.4, 0.14, 0.14); g.translate(0, 9.3, 0); g.deleteAttribute('uv'); return g.toNonIndexed(); })(),
  ]);
  const poles = [], pw = [];
  let prevTops = null;
  for (let d = 0; d < len; d += 62) {
    roadAt(d, s);
    const x = s.x + s.rx * 12.5, z = s.z + s.rz * 12.5, y = surf(s, 12.5) - 0.4;
    const yaw = Math.atan2(s.tx, s.tz);
    poles.push({ x, y, z, yaw });
    const tops = [-1.05, 0, 1.05].map(o => [x + s.rx * o, y + 9.45 + (o === 0 ? 0.35 : 0), z + s.rz * o]);
    if (prevTops) for (let k = 0; k < 3; k++) {
      const a = prevTops[k], b = tops[k];
      const SEG = 12;
      for (let i = 0; i < SEG; i++) {
        const t0 = i / SEG, t1 = (i + 1) / SEG;
        const sag = (t) => -4 * 1.1 * t * (1 - t);
        pw.push(a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0 + sag(t0), a[2] + (b[2] - a[2]) * t0,
                a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1 + sag(t1), a[2] + (b[2] - a[2]) * t1);
      }
    }
    prevTops = tops;
  }
  const poleMesh = new THREE.InstancedMesh(poleGeo, new THREE.MeshStandardMaterial({ color: 0x5c4a3a, roughness: 1 }), poles.length);
  poles.forEach((p, i) => { q.setFromAxisAngle(up, p.yaw + Math.PI / 2); m4.compose(new THREE.Vector3(p.x, p.y, p.z), q, new THREE.Vector3(1, 1, 1)); poleMesh.setMatrixAt(i, m4); });
  poleMesh.castShadow = true;
  group.add(poleMesh);
  const pwg = new THREE.BufferGeometry(); pwg.setAttribute('position', new THREE.Float32BufferAttribute(pw, 3));
  group.add(new THREE.LineSegments(pwg, new THREE.LineBasicMaterial({ color: 0x1c1c1c })));

  // delineator posts with reflectors
  const dPost = new THREE.BoxGeometry(0.08, 1.1, 0.12); dPost.translate(0, 0.55, 0);
  const dRef = new THREE.BoxGeometry(0.09, 0.16, 0.08); dRef.translate(0, 0.95, 0);
  const dl = [];
  for (let d = 0; d < len; d += 48) for (const side of [-1, 1]) {
    roadAt(d + (side > 0 ? 0 : 24), s);
    const off = 5.9 * side, x = s.x + s.rx * off, z = s.z + s.rz * off;
    dl.push({ x, y: surf(s, off), z, yaw: Math.atan2(s.tx, s.tz), side });
  }
  const dpm = new THREE.InstancedMesh(dPost, new THREE.MeshStandardMaterial({ color: 0xe8e6e0, roughness: 0.6 }), dl.length);
  const reflMat = new THREE.MeshBasicMaterial({ color: 0xffffff, vertexColors: false });
  const drm = new THREE.InstancedMesh(dRef, reflMat, dl.length);
  const cc = new THREE.Color();
  dl.forEach((p, i) => {
    q.setFromAxisAngle(up, p.yaw); m4.compose(new THREE.Vector3(p.x, p.y, p.z), q, new THREE.Vector3(1, 1, 1));
    dpm.setMatrixAt(i, m4); drm.setMatrixAt(i, m4);
    drm.setColorAt(i, p.side > 0 ? cc.setRGB(1, 0.95, 0.9) : cc.setRGB(1, 0.7, 0.1));
  });
  dpm.castShadow = true;
  group.add(dpm, drm);

  // W-beam guardrail on fills
  const railRuns = [];
  for (const side of [-1, 1]) {
    let run = null;
    for (let d = 0; d < len; d += 2) {
      roadAt(d, s);
      const drop = s.y - surf(s, 10 * side);
      if (drop > 2.0) { if (!run) run = { side, a: d - 10 }; run.b = d + 10; }
      else if (run && d > run.b) { railRuns.push(run); run = null; }
    }
    if (run) railRuns.push(run);
  }
  const prof = [[0, 0.45], [0.04, 0.47], [0.09, 0.52], [0.09, 0.55], [0.03, 0.59], [0.09, 0.64], [0.09, 0.67], [0.04, 0.72], [0, 0.74]];
  const rp = [], ri = [], rposts = [];
  for (const r of railRuns) {
    const base = rp.length / 3;
    let rows = 0;
    for (let d = r.a; d <= r.b; d += 1) {
      roadAt(d, s);
      const off = (ROAD_HALF + 0.5) * r.side;
      for (const [o, h] of prof) { const oo = off - o * r.side; rp.push(s.x + s.rx * oo, s.y + h, s.z + s.rz * oo); }
      if (Math.round(d - r.a) % 2 === 0) rposts.push([s.x + s.rx * (off + 0.12 * r.side), s.y, s.z + s.rz * (off + 0.12 * r.side), Math.atan2(s.tx, s.tz)]);
      rows++;
    }
    const P = prof.length;
    for (let i = 0; i < rows - 1; i++) for (let k = 0; k < P - 1; k++) { const a = base + i * P + k, b = a + 1, c = a + P, e = c + 1; ri.push(a, b, c, b, e, c); }
  }
  if (rp.length) {
    const rg = new THREE.BufferGeometry(); rg.setAttribute('position', new THREE.Float32BufferAttribute(rp, 3)); rg.setIndex(ri); rg.computeVertexNormals();
    const rail = new THREE.Mesh(rg, new THREE.MeshStandardMaterial({ color: 0x8e9396, metalness: 0.55, roughness: 0.62, side: THREE.DoubleSide, envMapIntensity: 0.5 }));
    rail.castShadow = true; rail.receiveShadow = true; group.add(rail);
    const pg = new THREE.BoxGeometry(0.1, 0.95, 0.15); pg.translate(0, 0.25, 0);
    const pm = new THREE.InstancedMesh(pg, new THREE.MeshStandardMaterial({ color: 0x6f7376, metalness: 0.5, roughness: 0.7 }), rposts.length);
    rposts.forEach((p, i) => { q.setFromAxisAngle(up, p[3]); m4.compose(new THREE.Vector3(p[0], p[1], p[2]), q, new THREE.Vector3(1, 1, 1)); pm.setMatrixAt(i, m4); });
    pm.castShadow = true; group.add(pm);
    // yellow end markers
    const em = new THREE.MeshStandardMaterial({ map: canvasTex(64, 128, (g, w, h) => { g.fillStyle = '#f2c012'; g.fillRect(0, 0, w, h); g.fillStyle = '#111'; for (let k = -2; k < 8; k++) { g.beginPath(); g.moveTo(0, k * 24); g.lineTo(w, k * 24 + 30); g.lineTo(w, k * 24 + 42); g.lineTo(0, k * 24 + 12); g.fill(); } }), roughness: 0.6 });
    for (const r of railRuns) for (const d of [r.a, r.b]) {
      roadAt(d, s); const off = (ROAD_HALF + 0.5) * r.side;
      const mk = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.6), em);
      mk.position.set(s.x + s.rx * off, s.y + 0.75, s.z + s.rz * off); mk.rotation.y = Math.atan2(-s.tx, -s.tz) + (d === r.a ? 0 : Math.PI);
      group.add(mk);
    }
  }

  // limestone boulders at the foot of cuts
  const bl = [];
  for (let d = 0; d < len && bl.length < 900; d += 3) {
    roadAt(d, s);
    for (const side of [-1, 1]) {
      const off = (ROAD_HALF + 1.2 + rnd() * 6) * side;
      if (surf(s, off + side * 3) - s.y < 2.5 || rnd() > 0.35) continue;
      bl.push([s.x + s.rx * off, surf(s, off), s.z + s.rz * off, 0.2 + rnd() * rnd() * 1.1]);
    }
  }
  const bgeo = new THREE.IcosahedronGeometry(1, 1);
  { const p = bgeo.attributes.position, mp = new Map(); for (let i = 0; i < p.count; i++) { const k = p.getX(i).toFixed(3) + p.getY(i).toFixed(3) + p.getZ(i).toFixed(3); if (!mp.has(k)) mp.set(k, 0.75 + rnd() * 0.45); const f = mp.get(k); p.setXYZ(i, p.getX(i) * f * 1.3, Math.max(p.getY(i) * f * 0.7, -0.3), p.getZ(i) * f); } bgeo.computeVertexNormals(); }
  const bm = new THREE.InstancedMesh(bgeo, new THREE.MeshStandardMaterial({ color: 0xc9c2b2, roughness: 0.9, flatShading: true }), bl.length);
  bl.forEach((b, i) => { q.setFromAxisAngle(up, rnd() * 6.28); m4.compose(new THREE.Vector3(b[0], b[1], b[2]), q, new THREE.Vector3(b[3], b[3], b[3])); bm.setMatrixAt(i, m4); });
  bm.castShadow = true; bm.receiveShadow = true; group.add(bm);

  // signs
  const signs = [
    { s: 260, tex: speedSign(), w: 0.9, h: 1.15 },
    { s: 1700, tex: guideSign(['Johnson City', '12'], ['Fredericksburg', '31']), w: 3.6, h: 1.7 },
    { s: 3400, tex: speedSign(), w: 0.9, h: 1.15 },
    { s: 4900, tex: guideSign(['Luckenbach', '6'], ['Stonewall', '14']), w: 3.6, h: 1.7 },
  ];
  const postM = new THREE.MeshStandardMaterial({ color: 0x9a9a9a, metalness: 0.6, roughness: 0.5 });
  for (const sg of signs) {
    roadAt(sg.s, s);
    const off = 5.7, x = s.x + s.rx * off, z = s.z + s.rz * off, y = surf(s, off);
    const g = new THREE.Group();
    const face = new THREE.Mesh(new THREE.PlaneGeometry(sg.w, sg.h), new THREE.MeshStandardMaterial({ map: sg.tex, roughness: 0.5 }));
    face.position.y = 2.1 + sg.h / 2;
    const back = new THREE.Mesh(new THREE.PlaneGeometry(sg.w, sg.h), postM); back.rotation.y = Math.PI; back.position.copy(face.position); back.position.z -= 0.01;
    g.add(face, back);
    const nPosts = sg.w > 2 ? [-sg.w * 0.3, sg.w * 0.3] : [0];
    for (const px of nPosts) { const p = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 2.1 + sg.h), postM); p.position.set(px, (2.1 + sg.h) / 2, -0.04); p.castShadow = true; g.add(p); }
    face.castShadow = true;
    g.position.set(x, y, z);
    g.rotation.y = Math.atan2(-s.tx, -s.tz);
    group.add(g);
  }

  // far-off farmhouse yard lights (night ambience)
  const lampGeo = new THREE.SphereGeometry(0.35, 8, 6);
  const lamps = [];
  for (let i = 0; i < 400 && lamps.length < 70; i++) {
    const x = (rnd() * 2 - 1) * (HALF - 100), z = (rnd() * 2 - 1) * (HALF - 100);
    if (distAt(x, z) < 80) continue;
    lamps.push([x, heightAt(x, z) + 5.5, z]);
  }
  const lampMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const lm = new THREE.InstancedMesh(lampGeo, lampMat, lamps.length);
  lamps.forEach((p, i) => { m4.makeTranslation(p[0], p[1], p[2]); lm.setMatrixAt(i, m4); });
  group.add(lm);

  return { group, reflMat, lampMat };
}

function canvasTex(w, h, draw) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  return t;
}
function speedSign() {
  return canvasTex(256, 330, (g, w, h) => {
    g.fillStyle = '#f4f3ee'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#111'; g.lineWidth = 10; g.strokeRect(14, 14, w - 28, h - 28);
    g.fillStyle = '#111'; g.textAlign = 'center'; g.font = 'bold 50px Arial';
    g.fillText('SPEED', w / 2, 90); g.fillText('LIMIT', w / 2, 145);
    g.font = 'bold 140px Arial'; g.fillText('65', w / 2, 285);
  });
}
function guideSign(a, b) {
  return canvasTex(720, 340, (g, w, h) => {
    g.fillStyle = '#0d6b3c'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#f2f2ea'; g.lineWidth = 8; g.beginPath(); g.roundRect(14, 14, w - 28, h - 28, 22); g.stroke();
    g.fillStyle = '#f2f2ea'; g.font = 'bold 74px Arial';
    g.textAlign = 'left'; g.fillText(a[0], 52, 135); g.fillText(b[0], 52, 260);
    g.textAlign = 'right'; g.fillText(a[1], w - 52, 135); g.fillText(b[1], w - 52, 260);
  });
}
