import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { road, roadAt, heightAt, surfaceAt as surfaceAt0, buildRoadMesh, roadMaterial, TOWN, PAVE, DS } from './world.js';
// map routes with a street network: everything stands on the real (lidar) ground the roads are built on
const surfaceAt = (x, z) => (TOWN.roadY ? TOWN.roadY(x, z) + 0.075 : surfaceAt0(x, z));
import { loadCar } from './carmodel.js';
import { attachAtmosphere } from './atmosphere.js';
import { buildNetwork } from './network.js';
import { buildMarkings } from './markings.js';
import { keepMinor, buildPavementArea } from './pavement.js';
import { mulberry32 } from './noise.js';

// Real-map town: side streets, buildings, parking lots, stop signs, traffic signals (with a working
// signal controller) and cross traffic that obeys them. Data comes from OpenStreetMap (see routes/).

const LW = 3.4;
const rnd = mulberry32(2766);

// ---------- polyline helpers ----------
function chaikin(pts, it = 2) {
  let p = pts;
  for (let k = 0; k < it; k++) {
    const o = [p[0]];
    for (let i = 0; i < p.length - 1; i++) { const a = p[i], b = p[i + 1]; o.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]); }
    o.push(p[p.length - 1]); p = o;
  }
  return p;
}
export function polyPath(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const len = cum[cum.length - 1];
  let k = 0;
  const at = (s, out = {}) => {
    s = Math.max(0, Math.min(len - 1e-4, s));
    if (cum[k] > s) k = 0;
    while (k < pts.length - 2 && cum[k + 1] < s) k++;
    const a = pts[k], b = pts[k + 1], L = Math.max(cum[k + 1] - cum[k], 1e-6), f = (s - cum[k]) / L;
    out.x = a[0] + (b[0] - a[0]) * f; out.z = a[1] + (b[1] - a[1]) * f;
    out.tx = (b[0] - a[0]) / L; out.tz = (b[1] - a[1]) / L; out.rx = -out.tz; out.rz = out.tx;
    out.y = surfaceAt(out.x, out.z); out.grade = 0;
    return out;
  };
  // nearest arc length to a point
  const near = (x, z) => { let best = 1e18, bs = 0; for (let i = 0; i < pts.length - 1; i++) { const a = pts[i], b = pts[i + 1], dx = b[0] - a[0], dz = b[1] - a[1], L2 = dx * dx + dz * dz || 1; const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / L2)); const px = a[0] + dx * t, pz = a[1] + dz * t, d = (px - x) ** 2 + (pz - z) ** 2; if (d < best) { best = d; bs = cum[i] + t * Math.sqrt(L2); } } return bs; };
  return { at, len, near };
}
// nearest s on the main route to a point
export function routeS(x, z) {
  const { P, M } = road; let best = 1e18, bm = 0;
  for (let m = 0; m < M; m++) { const d = (P[m * 2] - x) ** 2 + (P[m * 2 + 1] - z) ** 2; if (d < best) { best = d; bm = m; } }
  return bm * DS;
}

// ---------- canvas textures ----------
function stopTex() {
  const c = document.createElement('canvas'); c.width = c.height = 256; const g = c.getContext('2d');
  g.translate(128, 128);
  const oct = (r) => { g.beginPath(); for (let i = 0; i < 8; i++) { const a = Math.PI / 8 + i * Math.PI / 4; g.lineTo(Math.cos(a) * r, Math.sin(a) * r); } g.closePath(); };
  g.fillStyle = '#fff'; oct(127); g.fill(); g.fillStyle = '#b3141b'; oct(117); g.fill();
  g.fillStyle = '#fff'; g.font = 'bold 74px Arial, Helvetica, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('STOP', 0, 4);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; return t;
}
function nameTex(text) {
  const c = document.createElement('canvas'); c.width = 512; c.height = 96; const g = c.getContext('2d');
  g.fillStyle = '#1d6b3a'; g.fillRect(0, 0, 512, 96); g.strokeStyle = '#fff'; g.lineWidth = 5; g.strokeRect(6, 6, 500, 84);
  g.fillStyle = '#fff'; g.font = 'bold 50px Arial, Helvetica, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  let t = text.replace(/^(North|South|East|West) /, '').replace(' Avenue', ' Av').replace(' Street', ' St').replace(' Road', ' Rd').replace(' Lane', ' Ln');
  g.fillText(t.toUpperCase(), 256, 52);
  const tx = new THREE.CanvasTexture(c); tx.colorSpace = THREE.SRGBColorSpace; tx.anisotropy = 4; return tx;
}

// ---------- static town meshes ----------
export function buildTown(T, LOW) {
  const D = TOWN.data, group = new THREE.Group();
  // side streets: one merged ribbon mesh (pushed slightly back so the main road always wins where they overlap)
  const sideMat = roadMaterial(T).clone();
  sideMat.onBeforeCompile = roadMaterial(T).onBeforeCompile; sideMat.customProgramCacheKey = () => 'road';
  sideMat.polygonOffset = true; sideMat.polygonOffsetFactor = 1; sideMat.polygonOffsetUnits = 3;
  const geos = [];
  if (TOWN.plan) {
    // one continuous pavement: kept roads + driveways that lead somewhere + parking lots they reach
    const keep = TOWN.plan.keep || (TOWN.plan.keep = keepMinor(TOWN.plan, D));
    const area = TOWN.plan.area || (TOWN.plan.area = buildPavementArea(TOWN.plan, keep, D.parking, D.pave));
    group.add(buildNetwork(TOWN.plan, T, TOWN.groundMat, { urban: D.urban, area }));
    group.add(buildMarkings(TOWN.plan)); window.__net = TOWN.plan;
  }
  else for (const r of D.roads) {
    const pts = r.pts.length > 2 ? chaikin(r.pts, 2) : r.pts;
    const P = polyPath(pts); if (P.len < 2) continue;
    const ow = r.mark === 1, n = Math.max(1, Math.round(r.hw * 2 / LW));
    const samp = (s, o) => { P.at(s, o); o.hp = r.hw; o.nf = ow ? n : Math.max(1, Math.round(n / 2)); o.nb = ow ? 0 : o.nf; o.mark = r.mark; o.edge = r.cls === 'trunk' || r.cls === 'secondary' ? 1 : 0; return o; };
    const m = buildRoadMesh(T, { sample: samp, len: P.len, shoulder: false, step: 2, lift: 0.07, material: sideMat, ground: (x, z) => Math.max(surfaceAt(x, z), heightAt(x, z)) });
    geos.push(m.geometry);
  }
  if (geos.length) { const g = mergeGeometries(geos, false); const mesh = new THREE.Mesh(g, sideMat); mesh.receiveShadow = true; mesh.renderOrder = -2.5; group.add(mesh); }

  // parking lots
  const lotGeos = [];
  for (const p of TOWN.plan ? [] : D.parking) {   // map routes: lots are part of the pavement area
    const shape = p.pts.map((q) => new THREE.Vector2(q[0], q[1]));
    if (THREE.ShapeUtils.isClockWise(shape)) shape.reverse();
    const tri = THREE.ShapeUtils.triangulateShape(shape, []);
    const pos = [], uv = [];
    for (const v of shape) { pos.push(v.x, (TOWN.roadY ? TOWN.roadY(v.x, v.y) + 0.03 : heightAt(v.x, v.y)) + 0.06, v.y); uv.push(v.x / 3.6, v.y / 3.6); }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(tri.flat().map((i) => i)); g.computeVertexNormals();
    // triangulateShape winding gives downward normals for CCW in x/z: flip if needed
    if (g.attributes.normal.getY(0) < 0) { const ix = g.index.array; for (let i = 0; i < ix.length; i += 3) { const t = ix[i + 1]; ix[i + 1] = ix[i + 2]; ix[i + 2] = t; } g.computeVertexNormals(); }
    lotGeos.push(g);
  }
  if (lotGeos.length) {
    const lotMat = new THREE.MeshStandardMaterial({ map: T.asphalt.alb, color: 0xb9b6b0, roughness: 0.92, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 4 });
    const mesh = new THREE.Mesh(mergeGeometries(lotGeos, false), lotMat); mesh.receiveShadow = true; group.add(mesh);
  }

  // buildings: footprints extruded, Hill Country palette (cream limestone, tan stucco, white, brick, metal)
  const PAL = [[0.80, 0.74, 0.62], [0.76, 0.68, 0.54], [0.86, 0.85, 0.80], [0.58, 0.36, 0.28], [0.70, 0.66, 0.58], [0.62, 0.64, 0.64]];
  const bpos = [], bnor = [], bcol = [], buv = [], bw = [], bidx = [];
  let vb = 0;
  for (const b of D.buildings) {
    let pts = b.pts.map((q) => [q[0], q[1]]);
    let area = 0; for (let i = 0; i < pts.length; i++) { const a = pts[i], c = pts[(i + 1) % pts.length]; area += a[0] * c[1] - c[0] * a[1]; }
    if (area < 0) pts.reverse();
    area = Math.abs(area / 2);
    let y0 = 1e9; for (const q of pts) y0 = Math.min(y0, TOWN.roadY ? TOWN.roadY(q[0], q[1]) : heightAt(q[0], q[1]));
    y0 -= 0.4;
    const canopy = b.kind === 'roof';
    const h = b.h || (canopy ? 4.8 : b.kind === 'house' || b.kind === 'cabin' || b.kind === 'shed' ? 3.6 + rnd() * 1.2 : area > 900 ? 6.5 + rnd() * 2 : 4.6 + rnd() * 2.4);
    const metal = b.kind === 'barn' || b.kind === 'shed' || canopy;
    const base = metal ? PAL[5] : PAL[Math.floor(rnd() * 5)], j = 0.9 + rnd() * 0.15;
    const col = base.map((c) => c * j * 0.82);
    const bseed = Math.floor(rnd() * 97);
    const yb = canopy ? y0 + h : y0, yt = y0 + h + (canopy ? 0.6 : 0);
    // walls
    let u = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], c = pts[(i + 1) % pts.length], L = Math.hypot(c[0] - a[0], c[1] - a[1]); if (L < 0.05) continue;
      const nx = (c[1] - a[1]) / L, nz = -(c[0] - a[0]) / L;   // outward for CCW in x/z (z down)
      const quad = [[a[0], yb, a[1], u, 0], [c[0], yb, c[1], u + L, 0], [c[0], yt, c[1], u + L, yt - yb], [a[0], yt, a[1], u, yt - yb]];
      for (const q of quad) { bpos.push(q[0], q[1], q[2]); bnor.push(-nx, 0, -nz); bcol.push(...col); buv.push(q[3], q[4] + (canopy ? 99 : 0)); bw.push(1, bseed); }
      bidx.push(vb, vb + 1, vb + 2, vb, vb + 2, vb + 3); vb += 4; u += L;
    }
    // roof (and the underside of a canopy)
    const shape = pts.map((q) => new THREE.Vector2(q[0], q[1]));
    const tri = THREE.ShapeUtils.triangulateShape(shape, []);
    const rc = metal ? [0.56, 0.58, 0.58] : [0.42, 0.40, 0.37];
    for (const [yy, up] of canopy ? [[yt, 1], [yb, -1]] : [[yt, 1]]) {
      const v0 = vb;
      for (const q of pts) { bpos.push(q[0], yy, q[1]); bnor.push(0, up, 0); bcol.push(...rc); buv.push(q[0], q[1]); bw.push(0, bseed); vb++; }
      for (const t of tri) { if (up > 0) bidx.push(v0 + t[0], v0 + t[2], v0 + t[1]); else bidx.push(v0 + t[0], v0 + t[1], v0 + t[2]); }
    }
  }
  if (bpos.length) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(bpos, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(bnor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(bcol, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(buv, 2));
    g.setAttribute('aWall', new THREE.Float32BufferAttribute(bw, 2)); g.setIndex(bidx);
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide });
    mat.customProgramCacheKey = () => 'bldg';
    mat.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute vec2 aWall; varying vec2 vW; varying vec2 vBU;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvW = aWall; vBU = uv;');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec2 vW; varying vec2 vBU; float gW = 0.0; float bSeed = 0.0;\nfloat hh(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }')
        .replace('#include <color_fragment>', `#include <color_fragment>
          bSeed = floor(vW.y + 0.5);
          if (vW.x > 0.5 && vBU.y < 90.0) {
            // stone/stucco texture, base grime, and a window grid with some blank bays
            float u = vBU.x, v = vBU.y;
            float course = step(0.94, fract(v / 0.42)) * 0.06 + (hh(floor(vec2(u / 0.9 + floor(v / 0.42) * 0.5, v / 0.42)) + bSeed) - 0.5) * 0.08;
            diffuseColor.rgb *= 1.0 - course;
            diffuseColor.rgb *= mix(0.72, 1.0, smoothstep(0.0, 0.6, v));
            float fl = floor(v / 3.4), lv = v - fl * 3.4, bay = floor(u / 3.0), bu = fract(u / 3.0);
            float win = step(0.9, lv) * step(lv, 2.6) * step(0.22, bu) * step(bu, 0.78) * step(0.35, hh(vec2(bay, fl) + bSeed));
            if (fl < 0.5) win *= step(0.4, hh(vec2(bay * 1.7, 3.0) + bSeed));
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.05, 0.065, 0.08), win);
            gW = win;
          }`)
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.12, gW);');
    };
    const mesh = new THREE.Mesh(g, mat); mesh.castShadow = true; mesh.receiveShadow = true; group.add(mesh);
  }

  // crosswalks (marked) as ladder decals
  const cwGeos = [];
  for (const c of TOWN.plan ? [] : D.crossings) {   // map routes: crosswalks come from the markings rules
    let best = null;
    const rs = routeS(c.x, c.z), q = roadAt(rs, {});
    if (Math.hypot(q.x - c.x, q.z - c.z) < 4) best = { x: q.x, z: q.z, tx: q.tx, tz: q.tz, hw: q.hp, y: (TOWN.roadY ? surfaceAt(q.x, q.z) : q.y) + 0.03 };
    else for (const r of D.roads) { const P = polyPath(r.pts), s = P.near(c.x, c.z), o = P.at(s, {}); if (Math.hypot(o.x - c.x, o.z - c.z) < 3) { best = { x: o.x, z: o.z, tx: o.tx, tz: o.tz, hw: r.hw, y: o.y + (TOWN.roadY ? 0.03 : 0.11) }; break; } }
    if (!best) continue;
    for (let w = -best.hw + 0.4; w < best.hw - 0.3; w += 1.2) {
      const g = new THREE.PlaneGeometry(0.55, 3.0); g.rotateX(-Math.PI / 2);
      g.rotateY(Math.atan2(best.tx, best.tz));
      g.translate(best.x - best.tz * w, best.y, best.z + best.tx * w);
      cwGeos.push(g);
    }
  }
  const paint = new THREE.MeshStandardMaterial({ color: 0xd8d8d2, roughness: 0.7, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  if (cwGeos.length) { const m = new THREE.Mesh(mergeGeometries(cwGeos, false), paint); m.receiveShadow = true; group.add(m); }
  group.userData.paint = paint;
  return group;
}

// ---------- traffic control: stop signs + signals with a controller ----------
function signalHead(mats) {
  const g = new THREE.Group();
  const box = new THREE.Mesh(new THREE.BoxGeometry(0.36, 1.02, 0.26), new THREE.MeshStandardMaterial({ color: 0x2a2c22, roughness: 0.6 }));
  g.add(box);
  const back = new THREE.Mesh(new THREE.BoxGeometry(0.56, 1.24, 0.03), new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.8 }));
  back.position.z = -0.14; g.add(back);
  ['r', 'y', 'g'].forEach((k, i) => {
    const lamp = new THREE.Mesh(new THREE.CircleGeometry(0.115, 20), mats[k]); lamp.position.set(0, 0.32 - i * 0.32, 0.135); g.add(lamp);
    const visor = new THREE.Mesh(new THREE.CylinderGeometry(0.135, 0.135, 0.18, 16, 1, true, -Math.PI / 2, Math.PI), new THREE.MeshStandardMaterial({ color: 0x1d1f18, roughness: 0.7, side: THREE.DoubleSide }));
    visor.rotation.x = Math.PI / 2; visor.position.set(0, 0.32 - i * 0.32 + 0.02, 0.22); g.add(visor);
  });
  return g;
}
function lampMats() {
  const mk = (c) => new THREE.MeshStandardMaterial({ color: 0x1a1a18, emissive: new THREE.Color(c), emissiveIntensity: 0, roughness: 0.3 });
  return { r: mk(0xff2a12), y: mk(0xffb21a), g: mk(0x2affa0) };
}

export function buildControls(T, scene, paint) {
  const D = TOWN.data, group = new THREE.Group();
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x8c8f8c, metalness: 0.5, roughness: 0.5 });
  const controls = [];   // on our route, sorted by s: { s, type, sig, app }
  const stopBar = (x, z, tx, tz, a, b, y) => {   // white bar across lanes a..b (lateral offsets)
    const w = b - a; if (w <= 0.2) return;
    const g = new THREE.PlaneGeometry(w, 0.5); g.rotateX(-Math.PI / 2); g.rotateY(Math.atan2(tx, tz) + Math.PI);
    const m = (a + b) / 2; g.translate(x - tz * m, y, z + tx * m);
    const mesh = new THREE.Mesh(g, paint); mesh.receiveShadow = true; group.add(mesh);
  };
  // stop signs (OSM nodes sit at the stop line)
  const sTex = stopTex();
  for (const st of D.stops) {
    let s = routeS(st.x, st.z), q = roadAt(s, {});
    if (Math.hypot(q.x - st.x, q.z - st.z) > 6) continue;
    const sp = TOWN.net && TOWN.net.stopPoint(q.x, q.z, [q.tx, q.tz]);   // stop line at the edge of the junction's paving
    if (sp) { const s2 = routeS(sp[0], sp[1]); if (Math.abs(s2 - s) < 30) { s = s2; q = roadAt(s, {}); } }
    const sign = new THREE.Group();
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 2.3, 8), poleMat); post.position.y = 1.15; sign.add(post);
    const face = new THREE.Mesh(new THREE.CircleGeometry(0.38, 8), new THREE.MeshStandardMaterial({ map: sTex, roughness: 0.45 }));
    face.rotation.z = Math.PI / 8; face.position.set(0, 2.15, 0.05); sign.add(face);
    const backF = new THREE.Mesh(new THREE.CircleGeometry(0.38, 8), poleMat); backF.rotation.set(0, Math.PI, Math.PI / 8); backF.position.set(0, 2.15, 0.04); sign.add(backF);
    const off = q.hp + 1.3;
    sign.position.set(q.x + q.rx * off, surfaceAt(q.x + q.rx * off, q.z + q.rz * off), q.z + q.rz * off);
    sign.rotation.y = Math.atan2(-q.tx, -q.tz);
    sign.traverse((o) => { o.castShadow = true; });
    group.add(sign);
    const c = q.ow ? -q.hp : (q.nb - q.nf) / 2 * LW;
    if (!TOWN.plan) stopBar(q.x, q.z, q.tx, q.tz, c + 0.2, q.hp - 0.2, (TOWN.roadY ? surfaceAt(q.x, q.z) - 0.05 : q.y) + 0.08);
    controls.push({ s, type: 'stop' });
  }
  // signals
  const signals = [];
  const now = { t: 0 };
  // a divided road crossing another has a signal node on each carriageway: one controller per intersection
  const clusters = [];
  for (const sg of D.signals) { let c = clusters.find((q) => Math.hypot(q.x - sg.x, q.z - sg.z) < 45); if (!c) { c = { x: sg.x, z: sg.z, id: clusters.length, ref: null }; clusters.push(c); } sg._c = c; }
  D.signals.forEach((sg) => {
    const apps = sg.apps.filter((a) => a.incoming && a.pts.length >= 2);
    if (!apps.length) return;
    const dirOf = (a) => { const p = a.pts, b = p[p.length - 1], c = p[p.length - 2], L = Math.hypot(b[0] - c[0], b[1] - c[1]) || 1; return [(b[0] - c[0]) / L, (b[1] - c[1]) / L]; };
    const ref = sg._c.ref || (sg._c.ref = dirOf(apps[0]));
    const sig = { x: sg.x, z: sg.z, apps: [], offset: sg._c.id * 9, phase: 'A', state: {} };
    const routeIn = routeS(sg.x, sg.z);
    for (const a of apps) {
      const d = dirOf(a), grp = Math.abs(d[0] * ref[0] + d[1] * ref[1]) > 0.6 ? 'A' : 'B';
      const crossHW = Math.max(3, ...sg.apps.filter((b) => { const e = dirOf(b.pts.length >= 2 ? b : a); return Math.abs(e[0] * d[0] + e[1] * d[1]) < 0.6; }).map((b) => b.hw));
      const back = crossHW + 3.5;
      let sx = sg.x - d[0] * back, sz = sg.z - d[1] * back;
      const sp = TOWN.net && TOWN.net.stopPoint(sx, sz, d);
      if (sp && Math.hypot(sp[0] - sx, sp[1] - sz) < 30) { sx = sp[0]; sz = sp[1]; }
      // is this the approach our route uses?
      const rs = routeS(sx, sz), rq = roadAt(rs, {});
      const ours = Math.hypot(rq.x - sx, rq.z - sz) < 5 && (rq.tx * d[0] + rq.tz * d[1]) > 0.7;
      const hw = ours ? rq.hp : a.hw;
      const mats = lampMats();
      const app = { grp, dir: d, stop: [sx, sz], hw, mats, ours, name: a.name, pts: a.pts, ow: a.ow, nf: a.nf };
      sig.apps.push(app);
      // one mast per approach: OSM often tags the same approach twice (two signal nodes in one junction)
      const masts = sg._c.masts || (sg._c.masts = []);
      if (masts.some((m) => m.d[0] * d[0] + m.d[1] * d[1] > 0.85 && Math.hypot(m.x - sx, m.z - sz) < 14)) continue;
      masts.push({ d, x: sx, z: sz });
      // mast arm on the near-right corner, heads over the lanes
      const rx = -d[1], rz = d[0];
      const px = sx + rx * (hw + 2.2), pz = sz + rz * (hw + 2.2), py = surfaceAt(px, pz);
      const mast = new THREE.Group();
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.17, 6.8, 10), poleMat); pole.position.y = 3.4; mast.add(pole);
      const armL = hw + 1.4;
      const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.1, armL, 8), poleMat); arm.rotation.z = Math.PI / 2; arm.position.set(-armL / 2, 6.3, 0); mast.add(arm);
      const nh = hw > 5 ? 2 : 1;
      for (let k = 0; k < nh; k++) { const h = signalHead(mats); h.position.set(-(armL - 0.6) + k * (hw * 0.55), 5.6, 0.2); mast.add(h); }
      // street name blade on the mast
      const cross = sg.apps.find((b) => { const e = dirOf(b); return Math.abs(e[0] * d[0] + e[1] * d[1]) < 0.6 && b.name; });
      if (cross) { const blade = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 0.36), new THREE.MeshStandardMaterial({ map: nameTex(cross.name), roughness: 0.5 })); blade.position.set(-armL * 0.45, 6.75, 0.12); mast.add(blade); }
      mast.position.set(px, py, pz);
      mast.rotation.y = Math.atan2(-d[0], -d[1]);   // local +z faces oncoming drivers, local -x points across the lanes
      mast.traverse((o) => { o.castShadow = true; });
      group.add(mast);
      // stop bar across this approach's lanes
      const sy = TOWN.roadY ? surfaceAt(sx, sz) + 0.03 : (ours ? rq.y + 0.05 : surfaceAt(sx, sz)) + 0.12;
      const c = ours ? (rq.ow ? -rq.hp : (rq.nb - rq.nf) / 2 * LW) : (a.ow ? -hw : 0);
      if (!TOWN.plan) stopBar(sx, sz, d[0], d[1], c + 0.2, hw - 0.2, sy);
      if (ours) controls.push({ s: rs, type: 'signal', sig, app });
    }
    signals.push(sig);
  });
  controls.sort((a, b) => a.s - b.s);
  // controller: A green 16 s, yellow 3.5, all-red 1.5, B green 12, yellow 3.5, all-red 1.5
  const CYC = [['A', 'G', 16], ['A', 'Y', 3.5], ['-', 'R', 1.5], ['B', 'G', 12], ['B', 'Y', 3.5], ['-', 'R', 1.5]];
  const TOT = CYC.reduce((a, c) => a + c[2], 0);
  function stateOf(sig, grp, t) {
    let u = ((t + sig.offset) % TOT + TOT) % TOT;
    for (const [g, st, d] of CYC) { if (u < d) return g === grp ? st : 'R'; u -= d; }
    return 'R';
  }
  function update(dt, nightK) {
    now.t += dt;
    for (const sig of signals) for (const a of sig.apps) {
      const st = stateOf(sig, a.grp, now.t); a.state = st;
      const on = 5.5 * (nightK || 1);
      a.mats.r.emissiveIntensity = st === 'R' ? on : 0; a.mats.y.emissiveIntensity = st === 'Y' ? on : 0; a.mats.g.emissiveIntensity = st === 'G' ? on : 0;
    }
  }
  update(0);
  return { group, controls, signals, update, stateOf: (sig, grp) => stateOf(sig, grp, now.t), clock: now };
}

// ---------- cross traffic at the signals ----------
export function createCrossTraffic(scene, C, LOW) {
  const lanes = [];
  for (const sig of C.signals) for (const a of sig.apps) {
    if (a.ours) continue;
    // continue straight through: the outgoing street most in line with the approach
    const sg = TOWN.data.signals.find((q) => Math.abs(q.x - sig.x) < 0.1 && Math.abs(q.z - sig.z) < 0.1);
    let best = null, bd = -2;
    for (const o of sg.apps) {
      if (!o.outgoing || o.pts.length < 2) continue;
      const p = o.pts, b = p[p.length - 1], c = p[p.length - 2], L = Math.hypot(c[0] - b[0], c[1] - b[1]);
      const dd = ((c[0] - b[0]) / L) * a.dir[0] + ((c[1] - b[1]) / L) * a.dir[1];
      if (dd > bd) { bd = dd; best = o; }
    }
    if (!best || bd < 0.5) continue;
    const pts = chaikin([...a.pts, ...best.pts.slice(0, -1).reverse()], 2);
    const P = polyPath(pts);
    const sStop = P.near(a.stop[0], a.stop[1]);
    const lane = a.ow ? (a.nf > 1 ? -a.hw + LW * 1.5 : 0) : LW / 2;
    lanes.push({ P, sStop, app: a, sig, lane, cars: [], tNext: 1 + Math.random() * 6 });
  }
  const pool = [];
  const keys = [['pickup90', 0xf2f2ee], ['pickup2', null], ['suv', 0x23304a], ['pickup90', 0x7a1d1a], ['suv', 0xb8b9b5]];
  let ready = false;
  (async () => {
    for (const [k, color] of keys) {
      const m = await loadCar(k, { color: color ?? undefined, noLights: true, simplify: LOW ? 0.25 : 0, merge: LOW });
      m.car.visible = false;
      m.car.traverse((o) => { o.layers.enable(5); if (o.renderOrder !== 1) o.layers.enable(8); if (LOW) { o.layers.disable(0); o.layers.enable(9); } });
      attachAtmosphere(m.car); scene.add(m.car); pool.push({ m, busy: false }); ready = true;
    }
    ready = true;
  })().catch((e) => console.error('cross traffic', e));
  const o = {}, fwd = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0), right = new THREE.Vector3(), zz = new THREE.Vector3(), basis = new THREE.Matrix4();
  function update(dt) {
    if (!ready) return;
    for (const L of lanes) {
      L.tNext -= dt;
      const first = L.cars[L.cars.length - 1];
      if (L.tNext <= 0 && (!first || first.s > 22)) {
        const free = pool.filter((p) => !p.busy);
        if (free.length) { const p = free[Math.floor(Math.random() * free.length)]; p.busy = true; p.m.car.visible = true; L.cars.push({ p, s: 0, v: 11 + Math.random() * 3, vmax: 11 + Math.random() * 4 }); }
        L.tNext = 6 + Math.random() * 12;
      }
      for (let i = 0; i < L.cars.length; i++) {
        const c = L.cars[i], ahead = L.cars[i - 1];
        let target = c.vmax;
        const st = L.app.state, dStop = L.sStop - c.s - 2.6;
        if (dStop > -1) {
          const canStop = dStop > c.v * c.v / (2 * 4.5);
          if (st === 'R' || (st === 'Y' && canStop)) target = Math.min(target, Math.sqrt(Math.max(0, 2 * 3.0 * Math.max(0, dStop))));
        }
        if (ahead) { const gap = ahead.s - c.s - 7.5; target = Math.min(target, Math.max(0, gap * 0.9)); }
        c.v += Math.max(-6 * dt, Math.min(2.2 * dt, target - c.v)); c.v = Math.max(0, c.v);
        c.s += c.v * dt;
        L.P.at(c.s, o);
        const m = c.p.m;
        fwd.set(o.tx, 0, o.tz).normalize(); right.set(-fwd.z, 0, fwd.x); zz.crossVectors(fwd, up); basis.makeBasis(fwd, up, zz);
        m.car.quaternion.setFromRotationMatrix(basis);
        const x = o.x + right.x * L.lane, z = o.z + right.z * L.lane;
        m.car.position.set(x, surfaceAt(x, z) + 0.06, z);
        m.update(dt, c.v, 0, 0);
      }
      while (L.cars.length && L.cars[0].s > L.P.len - 2) { const c = L.cars.shift(); c.p.busy = false; c.p.m.car.visible = false; }
    }
  }
  return { update, roots: () => pool.filter((p) => p.busy).map((p) => p.m.car), dbg: () => ({ lanes: lanes.map((L) => [L.app.name, Math.round(L.P.len), Math.round(L.sStop), L.cars.length, +L.tNext.toFixed(1)]), pool: pool.length, ready }) };
}
