import * as THREE from 'three';
import { n2, fbm, clamp, lerp, smooth, GLSL_NOISE } from './noise.js';
import { erode } from './erosion.js';

// ---------- world constants ----------
export let HALF = 2000;            // main terrain half-size (m); real-map routes size it to the route
export let CELL = 5;               // terrain grid spacing (m)
export let RES = (2 * HALF) / CELL + 1;
// Lane-based road profile. Real OSM roads will fill this per segment (lanes, widths, markings).
export const PROFILE = { lanesEachWay: 1, laneWidth: 3.1, pavedShoulder: 0.1, gravelShoulder: 1.1, center: 'double_yellow', edge: 'none' };   // Hill Country ranch road (FM/RR style)
export const PAVE = PROFILE.lanesEachWay * PROFILE.laneWidth + PROFILE.pavedShoulder;   // pavement half width
export const ROAD_HALF = PAVE + PROFILE.gravelShoulder;                                   // incl. gravel shoulder
export const LANE = PROFILE.laneWidth / 2;                                                // right-lane centre offset
export const DS = 2;               // road sample spacing (m)
export const CORR = 40;
export const CUT_LEAN = 0.12;      // road-cut face lean (m per m of height, ~83 deg)            // fine corridor half width (m)

// ---------- base terrain: Hill Country (rolling, terraced limestone) ----------
// Edwards Plateau: a dissected limestone plateau. Broad flat-topped benches separated by steep
// ledgy risers, with wide flat creek valleys between them (not round sand-dune hills).
// ---------- town mode: a real route from map data, laid into a flat valley floor ----------
export const TOWN = { on: false };
export function setTown(data, height) {
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
  const grow = (p) => { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]); };
  for (const p of data.route) grow([p.x, p.z]);
  for (const r of data.roads) for (const p of r.pts) grow(p);
  Object.assign(TOWN, { on: true, data, box: [x0 - 60, x1 + 60, z0 - 60, z1 + 60], height: height || null });
  // world big enough for the whole route (+ 800 m of scenery around it); coarser grid for long routes
  let ext = 0; for (const p of data.route) ext = Math.max(ext, Math.abs(p.x), Math.abs(p.z));
  const half = Math.max(2000, Math.ceil((ext + 800) / 800) * 800);
  if (half !== HALF) allocGrid(half, half > 2400 ? 8 : 5);
  // valley floor level: average of the raw hills over the town
  let acc = 0, n = 0;
  for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) { acc += rawHeight(lerp(x0, x1, i / 10), lerp(z0, z1, j / 10)); n++; }
  TOWN.level = acc / n - 6;
}
export function townWeight(x, z) { return TOWN.on ? townW(x, z) : 0; }
function townW(x, z) {
  const b = TOWN.box, dx = Math.max(b[0] - x, 0, x - b[1]), dz = Math.max(b[2] - z, 0, z - b[3]);
  return 1 - smooth(0, 520, Math.hypot(dx, dz));
}
export function baseHeight(x, z) {
  if (TOWN.height) return TOWN.height(x, z);          // real ground (USGS lidar terrain) for map routes
  const h = rawHeight(x, z);
  if (!TOWN.on) return h;
  const w = townW(x, z);
  return w > 0 ? lerp(h, TOWN.level + 1.4 * n2(x / 420, z / 420) + 0.5 * n2(x / 90 + 3, z / 90), w) : h;
}
function rawHeight(x, z) {
  const wx = x + 180 * n2(x * 0.0005 + 3.1, z * 0.0005 - 1.7);
  const wz = z + 180 * n2(x * 0.0005 - 8.3, z * 0.0005 + 4.4);
  const n = fbm(wx / 1500, wz / 1500, 5);                     // ~ -0.7..0.7
  let t = clamp((n + 0.55) / 1.1, 0, 1);
  let h = t * 120;                                           // ~120 m of relief
  // big benches every ~24 m: mostly flat treads, short steep risers
  const S = 24, q = h / S, fl = Math.floor(q), fr = q - fl;
  const stepped = (fl + smooth(0.7, 0.95, fr)) * S;
  h = lerp(h, stepped, 0.72);
  // flat creek bottoms
  const floor = 14 + 4 * n2(x * 0.002, z * 0.002);
  h = floor + Math.max(0, h - floor) * smooth(0, 1, (h - floor) / 10 + 0.02) ;
  h += fbm(x / 160, z / 160, 3) * 2.2;                        // small-scale roughness
  h -= 55;
  const r = Math.hypot(x, z);
  const ridge = 1 - Math.abs(n2(x / 3800 + 7, z / 3800 - 2));
  h += ridge * ridge * 200 * smooth(2600, 9000, r);
  h += fbm(x / 2400 + 40, z / 2400, 3) * 70 * smooth(2200, 7000, r);
  return h;
}

// erosion delta on the main grid (filled by initWorld)
export let EROS = new Float32Array(RES * RES);
export function baseE(x, z) {
  const b = baseHeight(x, z);
  const fx = (x + HALF) / CELL, fz = (z + HALF) / CELL;
  if (fx < 0 || fz < 0 || fx >= RES - 1 || fz >= RES - 1) return b;
  const ix = Math.floor(fx), iz = Math.floor(fz), tx = fx - ix, tz = fz - iz, i = iz * RES + ix;
  const e = lerp(lerp(EROS[i], EROS[i + 1], tx), lerp(EROS[i + RES], EROS[i + RES + 1], tx), tz);
  return b + e;
}

export function groveDensity(x, z) {
  return smooth(-0.15, 0.4, fbm(x / 260 + 11, z / 260 - 5, 4) + 0.25 * n2(x / 60, z / 60));
}

// ---------- road ----------
// map route: fillet the street corners (turns at intersections), resample every DS metres, carry lane data along
function buildTownRoad() {
  const R = TOWN.data.route, pts = R.map((p) => [p.x, p.z]);
  const out = [], meta = [];
  const push = (x, z, k) => { out.push([x, z]); meta.push(k); };
  push(pts[0][0], pts[0][1], 0);
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const l1 = Math.hypot(b[0] - a[0], b[1] - a[1]), l2 = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const d1 = [(b[0] - a[0]) / l1, (b[1] - a[1]) / l1], d2 = [(c[0] - b[0]) / l2, (c[1] - b[1]) / l2];
    const th = Math.acos(clamp(d1[0] * d2[0] + d1[1] * d2[1], -1, 1));
    if (th < 0.05) { push(b[0], b[1], i); continue; }
    const rad = th > 0.9 ? 13 : 40;                                   // street corner vs. a bend in the road
    const t = Math.min(rad * Math.tan(th / 2), l1 * 0.45, l2 * 0.45);
    const p0 = [b[0] - d1[0] * t, b[1] - d1[1] * t], p1 = [b[0] + d2[0] * t, b[1] + d2[1] * t];
    for (let k = 0; k <= 8; k++) {   // quadratic Bezier through the corner ~ circular fillet
      const u = k / 8, w0 = (1 - u) * (1 - u), w1 = 2 * u * (1 - u), w2 = u * u;
      push(w0 * p0[0] + w1 * b[0] + w2 * p1[0], w0 * p0[1] + w1 * b[1] + w2 * p1[1], u < 0.5 ? i - 1 + 0.999 : i);
    }
  }
  push(pts[pts.length - 1][0], pts[pts.length - 1][1], pts.length - 1);
  const cum = [0];
  for (let i = 1; i < out.length; i++) cum.push(cum[i - 1] + Math.hypot(out[i][0] - out[i - 1][0], out[i][1] - out[i - 1][1]));
  const L = cum[cum.length - 1], M = Math.floor(L / DS) + 1, len = (M - 1) * DS;
  const P = new Float32Array(M * 2), SEG = new Float32Array(M);
  let k = 0;
  for (let m = 0; m < M; m++) {
    const sd = m * DS;
    while (k < out.length - 2 && cum[k + 1] < sd) k++;
    const f = clamp((sd - cum[k]) / Math.max(cum[k + 1] - cum[k], 1e-6), 0, 1);
    P[m * 2] = lerp(out[k][0], out[k + 1][0], f); P[m * 2 + 1] = lerp(out[k][1], out[k + 1][1], f);
    SEG[m] = meta[k];   // which map segment (route node index) this sample belongs to
  }
  // lanes / half width / speed limit / our lane offset per sample, eased over ~20 m at changes
  const LW = 3.4, NF = new Float32Array(M), NB = new Float32Array(M), OW = new Float32Array(M), HP = new Float32Array(M), V = new Float32Array(M), LO = new Float32Array(M);
  for (let m = 0; m < M; m++) {
    const r = R[Math.min(R.length - 1, Math.floor(SEG[m]))];
    NF[m] = r.nf; NB[m] = r.nb; OW[m] = r.ow; V[m] = r.v;
    HP[m] = Math.max(PAVE, (r.nf + r.nb) * LW / 2 + 0.3);
    const c = r.ow ? -HP[m] + 0.3 : (r.nb - r.nf) / 2 * LW;               // centre line (yellow) offset; one-way: left edge
    LO[m] = r.ow && r.nf === 1 ? 0 : c + LW / 2;                         // we drive in the lane next to the centre line
  }
  const ease = (A, W) => { const o = new Float32Array(M); for (let m = 0; m < M; m++) { let a = 0, n = 0; for (let j = -W; j <= W; j++) { const q = clamp(m + j, 0, M - 1); a += A[q]; n++; } o[m] = a / n; } return o; };
  const HPe = ease(HP, 6), LOe = ease(LO, 8);
  let Y = new Float32Array(M);
  for (let m = 0; m < M; m++) Y[m] = baseE(P[m * 2], P[m * 2 + 1]);
  Y = ease(ease(Y, 15), 15);
  for (let m = 0; m < M; m++) Y[m] -= 0.3;
  const T = new Float32Array(M * 2);
  for (let m = 0; m < M; m++) {
    const a = Math.max(0, m - 1), b = Math.min(M - 1, m + 1);
    const tx = P[b * 2] - P[a * 2], tz = P[b * 2 + 1] - P[a * 2 + 1], l = Math.hypot(tx, tz) || 1;
    T[m * 2] = tx / l; T[m * 2 + 1] = tz / l;
  }
  return { P, Y, T, M, len, open: true, NF, NB, OW, HP: HPe, V, LO: LOe, SEG, LW };
}
function buildRoad() {
  if (TOWN.on) return buildTownRoad();
  const N = 6000, raw = [];
  for (let i = 0; i < N; i++) {
    const th = (i / N) * Math.PI * 2;
    const r = 950 + 190 * Math.sin(2 * th + 0.7) + 105 * Math.sin(3 * th + 2.1) + 55 * Math.sin(5 * th + 0.3) + 24 * Math.sin(8 * th + 1.3);
    raw.push([Math.cos(th) * r, Math.sin(th) * r]);
  }
  const cum = [0];
  for (let i = 1; i <= N; i++) { const a = raw[i - 1], b = raw[i % N]; cum.push(cum[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1])); }
  const L = cum[N], M = Math.floor(L / DS), len = M * DS;
  const P = new Float32Array(M * 2);
  let k = 0;
  for (let m = 0; m < M; m++) {
    const s = (m / M) * L;
    while (cum[k + 1] < s) k++;
    const f = (s - cum[k]) / (cum[k + 1] - cum[k]);
    const a = raw[k], b = raw[(k + 1) % N];
    P[m * 2] = lerp(a[0], b[0], f); P[m * 2 + 1] = lerp(a[1], b[1], f);
  }
  let Y = new Float32Array(M);
  for (let m = 0; m < M; m++) Y[m] = baseE(P[m * 2], P[m * 2 + 1]);
  for (let pass = 0; pass < 4; pass++) {
    const W = 110, out = new Float32Array(M);
    let acc = 0;
    for (let j = -W; j <= W; j++) acc += Y[(j + M) % M];
    for (let m = 0; m < M; m++) { out[m] = acc / (2 * W + 1); acc += Y[(m + W + 1) % M] - Y[(m - W + M) % M]; }
    Y = out;
  }
  // bias the road a little low so it cuts through rock more often (Hill Country road cuts)
  // engineered road: limit grade to ~8% with forward/backward passes, then re-smooth
  const gmax = 0.08 * DS;
  for (let it = 0; it < 6; it++) {
    for (let m = 1; m < M * 2; m++) { const a = (m - 1) % M, b = m % M; Y[b] = Math.min(Math.max(Y[b], Y[a] - gmax), Y[a] + gmax); }
    for (let m = M * 2; m > 0; m--) { const a = m % M, b = (m - 1) % M; Y[b] = Math.min(Math.max(Y[b], Y[a] - gmax), Y[a] + gmax); }
  }
  { const W = 25, out = new Float32Array(M); let acc = 0;
    for (let j = -W; j <= W; j++) acc += Y[(j + M) % M];
    for (let m = 0; m < M; m++) { out[m] = acc / (2 * W + 1); acc += Y[(m + W + 1) % M] - Y[(m - W + M) % M]; }
    Y = out; }
  for (let m = 0; m < M; m++) Y[m] -= 0.6;
  const T = new Float32Array(M * 2);
  for (let m = 0; m < M; m++) {
    const a = (m - 1 + M) % M, b = (m + 1) % M;
    const tx = P[b * 2] - P[a * 2], tz = P[b * 2 + 1] - P[a * 2 + 1], l = Math.hypot(tx, tz);
    T[m * 2] = tx / l; T[m * 2 + 1] = tz / l;
  }
  return { P, Y, T, M, len };
}
export const road = {};
export function initWorld(drops = 70000) {
  const B = new Float32Array(RES * RES);
  for (let iz = 0; iz < RES; iz++) for (let ix = 0; ix < RES; ix++) B[iz * RES + ix] = baseHeight(-HALF + ix * CELL, -HALF + iz * CELL);
  const E = B.slice();
  if (!TOWN.height) erode(E, RES, drops, { seed: 7 });   // real terrain is already the real thing
  for (let i = 0; i < RES * RES; i++) {
    const ix = i % RES, iz = (i / RES) | 0;
    const edge = Math.max(Math.abs(-HALF + ix * CELL), Math.abs(-HALF + iz * CELL));
    EROS[i] = (E[i] - B[i]) * (1 - smooth(0.85 * HALF, 0.95 * HALF, edge));
  }
  Object.assign(road, buildRoad());
}

export function roadAt(s, out = {}) {
  const { P, Y, T, M, len } = road;
  s = road.open ? clamp(s, 0, len - 1e-3) : ((s % len) + len) % len;
  const fi = s / DS, i = Math.floor(fi) % M, j = road.open ? Math.min(i + 1, M - 1) : (i + 1) % M, f = fi - Math.floor(fi);
  if (road.HP) { out.hp = lerp(road.HP[i], road.HP[j], f); out.lo = lerp(road.LO[i], road.LO[j], f); out.v = road.V[i]; out.nf = road.NF[i]; out.nb = road.NB[i]; out.ow = road.OW[i]; out.mark = road.OW[i]; out.edge = 1; }
  else { out.hp = PAVE; out.lo = LANE; out.nf = out.nb = 1; out.mark = 0; out.edge = PROFILE.edge === 'white' ? 1 : 0; }
  out.x = lerp(P[i * 2], P[j * 2], f); out.z = lerp(P[i * 2 + 1], P[j * 2 + 1], f);
  out.y = lerp(Y[i], Y[j], f);
  const tx = lerp(T[i * 2], T[j * 2], f), tz = lerp(T[i * 2 + 1], T[j * 2 + 1], f), l = Math.hypot(tx, tz);
  out.tx = tx / l; out.tz = tz / l; out.rx = -out.tz; out.rz = out.tx;
  out.grade = (Y[j] - Y[i]) / DS;
  return out;
}

// Shape terrain around the road: cliffs in deep cuts, soft embankments on fills, limestone ledges.
export function shaped(x, z, d, ry, out) {
  // roads follow creek valleys: relief near the road is eased toward road level, hills rise beyond
  const raw = baseE(x, z);
  const base = ry + (raw - ry) * lerp(0.32, 1, smooth(18, 240, d));
  const cut = base - ry;
  const ditch = ROAD_HALF + 1.3;           // flat ditch between shoulder and any cut face
  let h = ry, rock = 0, wallEnd = ditch;
  if (cut > 0) {
    // real Hill Country cut: ditch, near-vertical bedded face (capped ~6-7.5 m), a bench, then a laid-back slope.
    // The visible rock face is a separate wall mesh (cliffs.js) that sits just in front of this profile.
    const steep = smooth(1.5, 3.8, cut);
    const wallH = Math.min(cut, 6.0 + 1.5 * (n2(x * 0.01, z * 0.01) * 0.5 + 0.5));
    const rest = cut - wallH, bench = 2.4;
    const gW = Math.max(cut * 2.6, 3);
    const hG = ry + cut * smooth(ditch, ditch + gW, d);
    const f0 = ditch + 0.5, fw = 0.5 + CUT_LEAN * wallH;
    const t1 = smooth(f0, f0 + fw, d);
    const t2 = rest > 0 ? smooth(f0 + fw + bench, f0 + fw + bench + rest * 1.9 + 2, d) : 0;
    const hS = ry + wallH * t1 + Math.max(rest, 0) * t2;
    h = lerp(hG, hS, steep);
    wallEnd = lerp(ditch + gW, f0 + fw, steep);
    rock = steep * smooth(ditch - 0.1, ditch + 0.4, d) * (1 - smooth(wallEnd + 0.2, wallEnd + 1.2, d));
    rock = Math.max(rock, steep * 0.35 * t2 * (1 - t2) * 4);
    if (out) { out.wallH = wallH; out.steep = steep; }
  } else {
    const w = lerp(16, 9, smooth(0, -6, cut));
    h = lerp(ry, base, smooth(ROAD_HALF + 0.6, ROAD_HALF + 0.6 + w, d));
  }
  if (d < ditch) h = Math.min(h, ry + 0.02);
  if (out && !(cut > 0)) { out.wallH = 0; out.steep = 0; }
  if (out) { out.rock = rock; out.cut = cut; out.ditch = ditch; out.wallEnd = wallEnd; }
  return h;
}

// ---------- height / distance fields (5 m grid) ----------
export let H = new Float32Array(RES * RES);
export let D = new Float32Array(RES * RES);
export let NI = new Int32Array(RES * RES).fill(-1);
export let ROCK = new Float32Array(RES * RES);
export let COL = new Uint8Array(RES * RES * 4);
function allocGrid(half, cell) {
  HALF = half; CELL = cell; RES = (2 * HALF) / CELL + 1;
  EROS = new Float32Array(RES * RES); H = new Float32Array(RES * RES); D = new Float32Array(RES * RES);
  NI = new Int32Array(RES * RES).fill(-1); ROCK = new Float32Array(RES * RES); COL = new Uint8Array(RES * RES * 4);
}

export function buildFields() {
  const { P, Y, M } = road;
  // distance field by splatting each road sample into nearby cells (radius 250 m)
  D.fill(999); NI.fill(-1);
  const R = 250, RC = Math.ceil(R / CELL);
  for (let m = 0; m < M; m++) {
    const px = P[m * 2], pz = P[m * 2 + 1], ex = road.HP ? road.HP[m] - PAVE : 0;   // wider streets: distance from an equivalent edge
    const cx = Math.round((px + HALF) / CELL), cz = Math.round((pz + HALF) / CELL);
    for (let iz = Math.max(0, cz - RC); iz <= Math.min(RES - 1, cz + RC); iz++) {
      const dz = -HALF + iz * CELL - pz;
      for (let ix = Math.max(0, cx - RC); ix <= Math.min(RES - 1, cx + RC); ix++) {
        const dx = -HALF + ix * CELL - px, d = Math.sqrt(dx * dx + dz * dz) - ex, i = iz * RES + ix;
        if (d < D[i]) { D[i] = d; NI[i] = m; }
      }
    }
  }
  const o = {};
  for (let iz = 0; iz < RES; iz++) {
    const z = -HALF + iz * CELL;
    for (let ix = 0; ix < RES; ix++) {
      const x = -HALF + ix * CELL, idx = iz * RES + ix, bm = NI[idx];
      let h;
      if (bm >= 0) { h = shaped(x, z, D[idx], Y[bm] - 0.3, o); ROCK[idx] = o.rock; }
      else { h = baseE(x, z); ROCK[idx] = 0; }
      h -= 9 * smooth(0.93 * HALF, HALF, Math.max(Math.abs(x), Math.abs(z)));
      H[idx] = h;
    }
  }
  if (TOWN.on) townFields();
  for (let iz = 0; iz < RES; iz++) for (let ix = 0; ix < RES; ix++) {
    const idx = iz * RES + ix;
    const hx = H[iz * RES + Math.min(ix + 1, RES - 1)] - H[iz * RES + Math.max(ix - 1, 0)];
    const hz = H[Math.min(iz + 1, RES - 1) * RES + ix] - H[Math.max(iz - 1, 0) * RES + ix];
    const c = groundColor(-HALF + ix * CELL, -HALF + iz * CELL, H[idx], Math.hypot(hx, hz) / (2 * CELL), D[idx], ROCK[idx]);
    COL[idx * 4] = c[0] * 255; COL[idx * 4 + 1] = c[1] * 255; COL[idx * 4 + 2] = c[2] * 255; COL[idx * 4 + 3] = 255;
  }
}

// town: every other street, building and parking lot also counts as "road" for placement (no trees in the
// middle of a street or inside a store) and for the ground colour; the main-route shaping above is unchanged
function townFields() {
  const T = TOWN.data;
  const splat = (pts, ex, R) => {
    for (let k = 0; k < pts.length - 1; k++) {
      const a = pts[k], b = pts[k + 1], L = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.max(1, Math.ceil(L / 2));
      for (let j = 0; j <= n; j++) {
        const px = lerp(a[0], b[0], j / n), pz = lerp(a[1], b[1], j / n), RC = Math.ceil(R / CELL);
        const cx = Math.round((px + HALF) / CELL), cz = Math.round((pz + HALF) / CELL);
        for (let iz = Math.max(0, cz - RC); iz <= Math.min(RES - 1, cz + RC); iz++) for (let ix = Math.max(0, cx - RC); ix <= Math.min(RES - 1, cx + RC); ix++) {
          const d = Math.hypot(-HALF + ix * CELL - px, -HALF + iz * CELL - pz) - ex, i = iz * RES + ix;
          if (d < D[i]) D[i] = d;
        }
      }
    }
  };
  for (const r of T.roads) splat(r.pts, r.hw - PAVE, 60);
  const inside = (poly, x, z) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], b = poly[j]; if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
  for (const p of [...T.buildings, ...T.parking]) {
    const ring = [...p.pts, p.pts[0]];
    splat(ring, -3, 30);
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9; for (const q of p.pts) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); z0 = Math.min(z0, q[1]); z1 = Math.max(z1, q[1]); }
    for (let iz = Math.max(0, Math.floor((z0 + HALF) / CELL)); iz <= Math.min(RES - 1, Math.ceil((z1 + HALF) / CELL)); iz++)
      for (let ix = Math.max(0, Math.floor((x0 + HALF) / CELL)); ix <= Math.min(RES - 1, Math.ceil((x1 + HALF) / CELL)); ix++)
        if (inside(p.pts, -HALF + ix * CELL, -HALF + iz * CELL)) D[iz * RES + ix] = Math.min(D[iz * RES + ix], -2);
  }
  for (let i = 0; i < RES * RES; i++) if (D[i] < 40) ROCK[i] = 0;
}
function mix3(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; }
// sRGB ground colour: dormant little-bluestem straw, caliche dirt, pale limestone
export function groundColor(x, z, h, slope, d, rock) {
  const straw = [0.66, 0.52, 0.30], tan = [0.56, 0.45, 0.31], olive = [0.44, 0.44, 0.26], caliche = [0.70, 0.64, 0.53];
  const a = n2(x * 0.004, z * 0.004), b = n2(x * 0.02 + 5, z * 0.02 - 3), c2 = n2(x * 0.07, z * 0.07);
  let c = mix3(straw, tan, smooth(-0.4, 0.5, a));
  c = mix3(c, olive, 0.45 * smooth(0.0, 0.7, b));
  c = mix3(c, caliche, 0.22 * smooth(0.45, 0.9, c2));
  c = mix3(c, [0.40, 0.40, 0.25], 0.35 * groveDensity(x, z));
  const lime = mix3([0.72, 0.68, 0.6], [0.6, 0.56, 0.48], 0.5 + 0.5 * Math.sin(h * 2.6));
  const r = Math.max(rock, smooth(0.65, 1.1, slope) * 0.7);
  c = mix3(c, lime, r);
  c = mix3(c, [0.55, 0.51, 0.45], 1 - smooth(ROAD_HALF - 0.2, ROAD_HALF + 1.2, d));
  return c.map(v => clamp(v, 0, 1));
}

export function heightAt(x, z) {
  const fx = (x + HALF) / CELL, fz = (z + HALF) / CELL;
  if (fx < 0 || fz < 0 || fx >= RES - 1 || fz >= RES - 1) return baseHeight(x, z);
  const ix = Math.floor(fx), iz = Math.floor(fz), tx = fx - ix, tz = fz - iz, i = iz * RES + ix;
  return lerp(lerp(H[i], H[i + 1], tx), lerp(H[i + RES], H[i + RES + 1], tx), tz);
}
// exact ground surface (uses the same road-cut shaping as the fine corridor mesh)
export function surfaceAt(x, z) {
  const ix = Math.round((x + HALF) / CELL), iz = Math.round((z + HALF) / CELL);
  if (ix < 0 || iz < 0 || ix >= RES || iz >= RES) return baseHeight(x, z);
  const i = iz * RES + ix;
  if (D[i] > 45 || NI[i] < 0) return heightAt(x, z);
  // refine nearest road sample around the cached one
  const { P, Y, M } = road; let bm = NI[i], best = 1e9;
  for (let k = -6; k <= 6; k++) { const m = (bm + k + M) % M, a = P[m * 2] - x, b = P[m * 2 + 1] - z, d2 = a * a + b * b; if (d2 < best) { best = d2; bm = m; } }
  const d = Math.sqrt(best);
  return d < 45 ? shaped(x, z, d, Y[bm] - 0.3) : heightAt(x, z);
}
export function distAt(x, z) {
  const ix = Math.round((x + HALF) / CELL), iz = Math.round((z + HALF) / CELL);
  if (ix < 0 || iz < 0 || ix >= RES || iz >= RES) return 999;
  return D[iz * RES + ix];
}

// ---------- shared ground shader: scanned texture layers, height-blended ----------
// layers in the texture array: 0 grass(dry), 1 rubble, 2 bedrock, 3 gravel, 4 cliff, 5 cliff2
const GROUND_PARS = /* glsl */`
uniform float uWet; uniform vec3 uGrassTint; uniform float uGreen;
uniform highp sampler2DArray tAlb; uniform highp sampler2DArray tNrm; uniform highp sampler2DArray tArm;
varying vec3 vWP; varying vec3 vWN; varying float vRock; varying float vCanopy; varying float vRoadD;
vec3 gN; // perturbed world normal
float lum3(vec3 c){ return dot(c, vec3(0.2126,0.7152,0.0722)); }
// planar (top-down) sample with a rotated second octave to hide tiling
void planar(int L, float sc, out vec3 alb, out vec3 nrm, out vec3 arm){
  vec2 uv = vWP.xz / sc;
  vec2 uv2 = mat2(0.8,-0.6,0.6,0.8) * vWP.xz / (sc*2.7) + 0.37;
  vec3 a1 = texture(tAlb, vec3(uv, float(L))).rgb;
#ifdef GROUND_LOW
  alb = a1;
#else
  vec3 a2 = texture(tAlb, vec3(uv2, float(L))).rgb;
  float m = vnoise(vWP.xz*0.07 + float(L)*3.1);
  alb = mix(a1, a2, smoothstep(0.35, 0.65, m)*0.6);
#endif
  nrm = texture(tNrm, vec3(uv, float(L))).rgb*2.0-1.0;
  arm = texture(tArm, vec3(uv, float(L))).rgb;
}
void triplanar(int L, float sc, vec3 N, out vec3 alb, out vec3 nW, out vec3 arm){
  vec3 bw = pow(abs(N), vec3(4.0)); bw /= dot(bw, vec3(1.0));
  vec3 p = vWP / sc;
  vec3 ax = texture(tAlb, vec3(p.zy, float(L))).rgb, ay = texture(tAlb, vec3(p.xz, float(L))).rgb, az = texture(tAlb, vec3(p.xy, float(L))).rgb;
  alb = ax*bw.x + ay*bw.y + az*bw.z;
  arm = texture(tArm, vec3(p.zy, float(L))).rgb*bw.x + texture(tArm, vec3(p.xz, float(L))).rgb*bw.y + texture(tArm, vec3(p.xy, float(L))).rgb*bw.z;
  vec3 tx = texture(tNrm, vec3(p.zy, float(L))).rgb*2.0-1.0, ty = texture(tNrm, vec3(p.xz, float(L))).rgb*2.0-1.0, tz = texture(tNrm, vec3(p.xy, float(L))).rgb*2.0-1.0;
  tx = vec3(tx.xy + N.zy, abs(tx.z)*N.x); ty = vec3(ty.xy + N.xz, abs(ty.z)*N.y); tz = vec3(tz.xy + N.xy, abs(tz.z)*N.z);
  nW = normalize(tx.zyx*bw.x + ty.xzy*bw.y + tz.xyz*bw.z);
}
vec3 planarN(vec3 t, vec3 N){ return normalize(vec3(t.x + N.x, abs(t.z)*N.y, -t.y + N.z)); }
`;
const GROUND_FRAG = (opts) => /* glsl */`
  vec3 N = normalize(vWN);
  float dist = length(vViewPosition);
  vec3 macro = diffuseColor.rgb;           // painted large-scale colour (vertex colour)
  vec3 albedo = macro; float rough = 0.95; float ao = 1.0;
  gN = N;
  ${opts.low && opts.rockTile ? `
  // Low, loose rocks: one triplanar limestone layer near the camera, flat painted colour beyond
  if (dist < 60.0) {
    vec3 ac, nc, rc;
    triplanar(4, ${(4.5 * opts.rockTile).toFixed(2)}, N, ac, nc, rc);
    ac = mix(ac, vec3(lum3(ac)) * vec3(1.0, 0.99, 0.96), 0.4) * 0.9;
    // weathered, soil-dusted tops (like the High version's ground-blended tops) and baked cavity darkening
    ac = mix(ac, texture(tAlb, vec3(vWP.xz / 2.8, 1.0)).rgb * 0.8, smoothstep(0.65, 0.95, N.y) * 0.65);
    ac *= clamp(lum3(macro) / 0.42, 0.45, 1.15);
    float f = smoothstep(35.0, 60.0, dist);
    albedo = mix(ac, macro, f); gN = normalize(mix(nc, N, f)); rough = max(rc.g, 0.78); ao = mix(1.0, rc.r, 0.75 * (1.0 - f));
  }
  if (false) {` : `if (dist < ${opts.low ? '150.0' : '520.0'}) {`}
    float slope = 1.0 - N.y;
    float nA = vnoise(vWP.xz*0.045), nB = vnoise(vWP.xz*0.19 + 3.0), nC = vnoise(vWP.xz*0.6);
    // layer weights
    float wCliff = clamp(max(vRock, smoothstep(0.48, 0.72, slope)), 0.0, 1.0);
    float wGravel = 1.0 - smoothstep(${(ROAD_HALF - 0.4).toFixed(2)}, ${(ROAD_HALF + 1.4).toFixed(2)}, vRoadD + (nB-0.5)*1.6);
    float wRubble = clamp(smoothstep(0.7, 0.9, nA*0.55 + nB*0.55)*0.5 + smoothstep(0.25, 0.45, slope)*0.7, 0.0, 1.0);
    float wBed = smoothstep(0.76, 0.9, vnoise(vWP.xz*0.025 + 11.0)) * (1.0 - smoothstep(0.08, 0.22, slope)) * 0.6;
    vec3 aG, nG, rG, aR, nR, rR, aB, nB2, rB, aV, nV, rV;
    planar(0, 3.2, aG, nG, rG);
    planar(1, 2.8, aR, nR, rR);
    planar(2, 5.0, aB, nB2, rB);
    float hG = rG.b + 0.15, hR = rR.b * (0.3 + wRubble), hB = rB.b * (0.25 + wBed);
    // height-aware blend of the soft layers (crisp natural transitions)
    vec3 w = vec3(hG * (1.0 - max(wRubble, wBed)*0.85), hR * wRubble * 1.6, hB * wBed * 1.8);
    w = pow(max(w, 0.0001), vec3(6.0)); w /= dot(w, vec3(1.0));
    albedo = aG*w.x*vec3(0.92,0.9,0.82) + aR*w.y*0.85 + aB*w.z*0.72;
    // dead-grass streaks so the open ground reads as a mat of grass, not sand
    float streak = vnoise(vec2(vWP.x*9.0 + vWP.z*2.0, vWP.z*1.5 - vWP.x*0.7))*0.6 + vnoise(vWP.xz*3.5)*0.4;
    albedo *= mix(1.0, 0.7 + 0.5*streak, w.x);
    vec3 tn = nG*w.x + nR*w.y + nB2*w.z;
    vec3 arm = rG*w.x + rR*w.y + rB*w.z;
    if (wGravel > 0.001) {
      planar(3, 2.4, aV, nV, rV);
      float g = smoothstep(0.0, 1.0, wGravel + (rV.b - 0.5)*0.6);
      albedo = mix(albedo, aV*0.62, g); tn = mix(tn, nV, g); arm = mix(arm, rV, g);
    }
    gN = planarN(tn, N);
    if (wCliff > 0.001) {
      vec3 ac, nc, rc, ac2, nc2, rc2;
      triplanar(4, ${(4.5 * (opts.rockTile || 1)).toFixed(2)}, N, ac, nc, rc);
      ${opts.low ? '' : `triplanar(5, ${(6.5 * (opts.rockTile || 1)).toFixed(2)}, N, ac2, nc2, rc2);
      float k = smoothstep(0.4, 0.6, vnoise(vWP.xz*0.02 + vWP.y*0.03));
      ac = mix(ac, ac2, k); nc = normalize(mix(nc, nc2, k)); rc = mix(rc, rc2, k);`}
      // strata banding for limestone
      ac = mix(ac, vec3(lum3(ac)) * vec3(1.0, 0.99, 0.96), 0.4) * 1.06;   // pale gray-white Edwards limestone
      ac *= (0.94 + 0.08*sin(vWP.y*3.1 + vnoise(vWP.xz*0.5)*2.0));
      float lich = smoothstep(0.55, 0.8, vnoise(vWP.xz*0.9 + vWP.y*0.6))*0.55 + smoothstep(0.6, 0.9, vnoise(vWP.xz*3.1 - vWP.y))*0.35;
      ac = mix(ac, s2l(vec3(0.38,0.39,0.33)), lich*0.6);
      ${opts.low ? 'ac *= 0.78;' : 'ac *= 0.82 - 0.12*smoothstep(0.3,0.8,vnoise(vWP.xz*0.2 + vWP.y*0.4));'}
      // crustose lichen + weathering spots: black, gray-green and the odd orange patch
      vec3 lp = vWP * ${(4.0 / (opts.rockTile || 1)).toFixed(2)};
      float sp1 = ${opts.low ? 'smoothstep(0.58, 0.66, vnoise(lp.xz + lp.y*0.7))' : 'smoothstep(0.58, 0.66, vnoise(lp.xz + lp.y*0.7) * 0.6 + vnoise(lp.zy*2.3) * 0.4)'};
      float sp2 = ${opts.low ? '0.0' : 'smoothstep(0.8, 0.86, vnoise(lp.xy*2.6 + 5.0) * 0.7 + vnoise(lp.zy*3.1) * 0.3)'};
      ac = mix(ac, s2l(vec3(0.25,0.26,0.24)), sp1 * 0.42);
      ac = mix(ac, s2l(vec3(0.70,0.55,0.32)), sp2 * 0.18);
      float c = smoothstep(0.0, 1.0, wCliff + (rc.b - 0.5)*0.5);
      albedo = mix(albedo, ac, c); gN = normalize(mix(gN, nc, c)); arm = mix(arm, rc, c);
    }
    rough = max(arm.g, 0.78); ao = mix(1.0, arm.r, 0.75);
    // keep the painted large-scale variation
    float ml = lum3(macro) / max(lum3(albedo), 0.02);
    albedo *= clamp(mix(1.0, ml, 0.35), 0.75, 1.3);
    // fade to painted colour in the distance
    float f = ${opts.low ? 'smoothstep(80.0, 150.0, dist)' : 'smoothstep(260.0, 520.0, dist)'};
    albedo = mix(albedo, macro, f); gN = normalize(mix(gN, N, f));
  }
  // distant hills read as cedar/oak covered (canopy speckle)
  float far = smoothstep(110.0, 300.0, dist), canopy = 0.0;
  if (far > 0.0) {   // (skipped for the near ground: saves 3 noise lookups per pixel)
    float can = vnoise(vWP.xz*0.11)*0.55 + vnoise(vWP.xz*0.37)*0.45 + vCanopy*0.45 - 0.28 + smoothstep(0.06, 0.25, 1.0 - N.y)*0.45 - (1.0 - smoothstep(0.02, 0.06, 1.0 - N.y))*0.12;
    canopy = smoothstep(0.16, 0.5, can) * far * (1.0 - vRock);
    albedo = mix(albedo, s2l(vec3(0.21,0.27,0.15)) * (0.8 + 0.35*vnoise(vWP.xz*0.25)), canopy*0.9);
  }
  albedo = mix(albedo, vec3(lum3(albedo)) * vec3(1.03, 1.0, 0.9), 0.28 * (1.0 - vRock));   // sun-bleached, less ochre
  // season: tint and green-up of the grass mat (not rock, not the canopy speckle)
  { float gw = (1.0 - vRock) * (1.0 - canopy);
    albedo = mix(albedo, albedo * uGrassTint, gw);
    albedo = mix(albedo, vec3(lum3(albedo)) * vec3(0.78, 1.08, 0.52) * 1.05, uGreen * 0.55 * gw); }
  // rain: darker, glossier ground
  albedo *= 1.0 - 0.33 * uWet; rough = mix(rough, 0.42, uWet * 0.65);
  ${opts.rockTile ? 'albedo = min(albedo, vec3(0.36, 0.35, 0.33)) * (0.8 + 0.25 * vnoise(vWP.xz * 3.0 + vWP.y * 2.0));   // loose rocks: realistic limestone albedo, never blown out' : ''}
  diffuseColor.rgb = albedo * ao;
`;
export function groundMaterial(T, opts = {}) {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
  mat.customProgramCacheKey = () => `ground|${opts.cull || 0}|${opts.bump === false ? 0 : 1}|${opts.rockTile || 1}|${opts.low ? 1 : 0}`;
  if (opts.low) mat.defines = { GROUND_LOW: '' };
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.tAlb = { value: T.alb }; sh.uniforms.tNrm = { value: T.nrm }; sh.uniforms.tArm = { value: T.arm };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWP; varying vec3 vWN; varying float vRock; varying float vCanopy; varying float vRoadD;\nattribute float aRock; attribute float aCanopy; attribute float aRoadD;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        #ifdef USE_INSTANCING
          ${opts.cull ? `if (distance((modelMatrix*instanceMatrix[3]).xyz, cameraPosition) > ${opts.cull.toFixed(1)}) transformed *= 0.0;` : ''}
        #endif`)
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>
        { vec4 w4 = vec4(transformed,1.0); vec3 wn = objectNormal;
          #ifdef USE_INSTANCING
            w4 = instanceMatrix * w4; wn = mat3(instanceMatrix) * wn;
          #endif
          vWP = (modelMatrix * w4).xyz; vWN = normalize(mat3(modelMatrix) * wn); }
        vRock = aRock; vCanopy = aCanopy; vRoadD = aRoadD;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + GLSL_NOISE + GROUND_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + GROUND_FRAG(opts))
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + (opts.bump === false ? '' : 'normal = normalize((viewMatrix * vec4(gN, 0.0)).xyz);'))
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = rough;');
  };
  return mat;
}

// ---------- terrain meshes ----------
export function buildTerrain(material, lodOn = false) {
  const group = new THREE.Group();
  const tiles = [];
  const TILES = 10, seg = (RES - 1) / TILES;
  const col = new THREE.Color();
  // terrain sinks under the fine road corridor
  const HT = new Float32Array(RES * RES);
  for (let i = 0; i < RES * RES; i++) HT[i] = H[i] - (TOWN.height ? 0 : 2.2 * (1 - smooth(CORR - 8, CORR - 1, D[i])));   // (sinks under the fine corridor mesh; real-map routes have none)
  const nrm = (ix, iz) => {
    const hx = HT[iz * RES + Math.min(ix + 1, RES - 1)] - HT[iz * RES + Math.max(ix - 1, 0)];
    const hz = HT[Math.min(iz + 1, RES - 1) * RES + ix] - HT[Math.max(iz - 1, 0) * RES + ix];
    const l = Math.hypot(hx, 2 * CELL, hz); return [-hx / l, 2 * CELL / l, -hz / l];
  };
  for (let tz = 0; tz < TILES; tz++) for (let tx = 0; tx < TILES; tx++) {
    const n = seg + 1, pos = new Float32Array(n * n * 3), nor = new Float32Array(n * n * 3), cols = new Float32Array(n * n * 3);
    const rk = new Float32Array(n * n), cn = new Float32Array(n * n), rd = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const gx = tx * seg + i, gz = tz * seg + j, g = gz * RES + gx, v = (j * n + i) * 3;
      const x = -HALF + gx * CELL, z = -HALF + gz * CELL;
      pos[v] = x; pos[v + 1] = HT[g]; pos[v + 2] = z;
      const nn = nrm(gx, gz); nor[v] = nn[0]; nor[v + 1] = nn[1]; nor[v + 2] = nn[2];
      col.setRGB(COL[g * 4] / 255, COL[g * 4 + 1] / 255, COL[g * 4 + 2] / 255, THREE.SRGBColorSpace);
      cols[v] = col.r; cols[v + 1] = col.g; cols[v + 2] = col.b;
      rk[j * n + i] = ROCK[g]; cn[j * n + i] = groveDensity(x, z); rd[j * n + i] = TOWN.plan ? 999 : D[g];   // map routes: roadsides come from the street network, not a gravel band
    }
    const quad = (idx, j, i, st) => { const a = j * n + i, b = a + st, c = a + n * st, d = c + st; idx.push(a, c, b, b, c, d); };
    const mk = (st) => { const idx = [];
      for (let j = 0; j < seg; j += st) for (let i = 0; i < seg; i += st) {
        // keep full resolution next to the road: a coarse quad would bridge over road cuts
        let near = st === 1;
        for (let jj = 0; jj <= st && !near; jj++) for (let ii = 0; ii <= st && !near; ii++) if (D[(tz * seg + j + jj) * RES + tx * seg + i + ii] < CORR + 12) near = true;
        if (near) { for (let jj = 0; jj < st; jj++) for (let ii = 0; ii < st; ii++) quad(idx, j + jj, i + ii, 1); }
        else quad(idx, j, i, st);
      }
      return new THREE.BufferAttribute(n * n > 65535 ? new Uint32Array(idx) : new Uint16Array(idx), 1); };
    const lods = lodOn ? [mk(1), mk(2), mk(4)] : [mk(1)];
    const idx = lods[0];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    geo.setAttribute('aRock', new THREE.BufferAttribute(rk, 1));
    geo.setAttribute('aCanopy', new THREE.BufferAttribute(cn, 1));
    geo.setAttribute('aRoadD', new THREE.BufferAttribute(rd, 1));
    geo.setIndex(idx); geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, material);
    mesh.receiveShadow = true; mesh.castShadow = true;
    group.add(mesh);
    tiles.push({ geo, lods, x0: -HALF + tx * seg * CELL, z0: -HALF + tz * seg * CELL, w: seg * CELL, cur: 0 });
  }
  // Low: tiles far from the camera use every 2nd / 4th vertex (10 m / 20 m grid); the far-terrain sheet
  // sits a few metres underneath, so the hairline seams between levels show ground, not sky
  group.userData.update = (cam) => {
    if (!lodOn) return;
    for (const t of tiles) {
      const dx = Math.max(t.x0 - cam.x, 0, cam.x - (t.x0 + t.w)), dz = Math.max(t.z0 - cam.z, 0, cam.z - (t.z0 + t.w));
      const d = Math.hypot(dx, dz), l = window.__noTerrLod ? 0 : d < 260 ? 0 : d < 800 ? 1 : 2;
      if (l !== t.cur) { t.cur = l; t.geo.setIndex(t.lods[l]); }
    }
  };
  return group;
}

// Fine 1 m corridor mesh along the road: cliffs, ledges, embankments
export function buildCorridor(material, coarse = false) {
  const group = new THREE.Group();
  const offs = [];
  for (let o = -CORR; o <= CORR + 1e-6;) {
    offs.push(o);
    const a = Math.abs(o);
    o += coarse ? (a < ROAD_HALF - 0.5 ? 2.0 : a < 24 ? 1.3 : 3.2) : a < ROAD_HALF - 0.5 ? 1.6 : a < 15 ? 0.4 : a < 24 ? 0.8 : 1.6;
  }
  // coarse version (Low, far chunks): 4 m rows, same 80 m chunk boundaries so the two swap per chunk
  const NA = offs.length, STEP = coarse ? 4.0 : 1.0, { len } = road;
  const NS = Math.ceil(len / STEP), CH = 80 / STEP;
  const s = {}, o = {}, col = new THREE.Color();
  for (let c0 = 0; c0 < NS; c0 += CH) {
    const rows = Math.min(CH, NS - c0) + 1;
    const pos = new Float32Array(rows * NA * 3), cols = new Float32Array(rows * NA * 3), rk = new Float32Array(rows * NA), cn = new Float32Array(rows * NA), rd = new Float32Array(rows * NA);
    for (let r = 0; r < rows; r++) {
      roadAt((c0 + r) * STEP, s);
      for (let k = 0; k < NA; k++) {
        const off = offs[k], x = s.x + s.rx * off, z = s.z + s.rz * off, d = Math.abs(off) - Math.max(0, (s.hp || PAVE) - PAVE);
        const h = shaped(x, z, d, s.y - 0.3, o);
        const v = (r * NA + k) * 3;
        pos[v] = x; pos[v + 1] = h; pos[v + 2] = z;
        rk[r * NA + k] = o.rock; cn[r * NA + k] = groveDensity(x, z); rd[r * NA + k] = TOWN.on ? Math.min(d, distAt(x, z)) : d;
      }
    }
    // normals from grid
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const idx = [];
    for (let r = 0; r < rows - 1; r++) for (let k = 0; k < NA - 1; k++) {
      const a = r * NA + k, b = a + 1, c = a + NA, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const nrm = geo.attributes.normal;
    // ensure normals face up (road frame may be mirrored)
    let flip = nrm.getY(Math.floor(NA / 2)) < 0;
    if (flip) { for (let i = 0; i < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; } geo.setIndex(idx); geo.computeVertexNormals(); }
    for (let i = 0; i < rows * NA; i++) {
      const ny = nrm.getY(i), slope = Math.sqrt(Math.max(0, 1 - ny * ny)) / Math.max(ny, 0.05);
      const c = groundColor(pos[i * 3], pos[i * 3 + 2], pos[i * 3 + 1], slope, rd[i], rk[i]);
      col.setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
      cols[i * 3] = col.r; cols[i * 3 + 1] = col.g; cols[i * 3 + 2] = col.b;
      rk[i] = Math.max(rk[i], smooth(0.75, 1.3, slope) * 0.9);
    }
    geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    geo.setAttribute('aRock', new THREE.BufferAttribute(rk, 1));
    geo.setAttribute('aCanopy', new THREE.BufferAttribute(cn, 1));
    geo.setAttribute('aRoadD', new THREE.BufferAttribute(rd, 1));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, material);
    mesh.receiveShadow = true; mesh.castShadow = true;
    group.add(mesh);
  }
  return group;
}

export function buildFarTerrain(material) {
  const SIZE = 40000, S = 220;
  const geo = new THREE.PlaneGeometry(SIZE, SIZE, S, S);
  geo.rotateX(-Math.PI / 2);
  const p = geo.attributes.position, cols = new Float32Array(p.count * 3), col = new THREE.Color();
  const rk = new Float32Array(p.count), cn = new Float32Array(p.count);
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i), edge = Math.max(Math.abs(x), Math.abs(z));
    const h = baseHeight(x, z) - 3 - 40 * (1 - smooth(0.86 * HALF, 0.985 * HALF, edge));
    p.setY(i, h);
    const c = groundColor(x, z, h, 0.1, 999, 0);
    col.setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
    cols[i * 3] = col.r; cols[i * 3 + 1] = col.g; cols[i * 3 + 2] = col.b;
    cn[i] = 0.6 + 0.4 * groveDensity(x, z);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  geo.setAttribute('aRock', new THREE.BufferAttribute(rk, 1));
  geo.setAttribute('aCanopy', new THREE.BufferAttribute(cn, 1));
  geo.setAttribute('aRoadD', new THREE.BufferAttribute(new Float32Array(p.count).fill(999), 1));
  geo.computeVertexNormals();
  return new THREE.Mesh(geo, material);
}

export function buildFieldTextures() {
  const data = new Float32Array(RES * RES * 4);
  for (let i = 0; i < RES * RES; i++) { data[i * 4] = H[i]; data[i * 4 + 1] = D[i]; data[i * 4 + 2] = ROCK[i]; }
  const ht = new THREE.DataTexture(data, RES, RES, THREE.RGBAFormat, THREE.FloatType);
  ht.minFilter = ht.magFilter = THREE.NearestFilter; ht.needsUpdate = true;
  const ct = new THREE.DataTexture(COL, RES, RES, THREE.RGBAFormat, THREE.UnsignedByteType);
  ct.minFilter = ct.magFilter = THREE.LinearFilter; ct.needsUpdate = true;
  return { ht, ct };
}

// ---------- road mesh: Texas chip seal ----------
// Generic ribbon: the main road (roadAt) or any map street (polyline sampler). Per-vertex lane data drives the
// paint: centre line, lane lines, edge lines, one-way / unmarked streets.
export function buildRoadMesh(T, opts = {}) {
  const samp = opts.sample || roadAt, len = opts.len || road.len, shoulder = opts.shoulder !== false;
  const STEP = opts.step || 1.0, M = Math.max(1, Math.floor(len / STEP));
  const prof = shoulder
    ? [[-1, -1.6, -0.45], [-1, -1.1, -0.04], [-1, -0.4, -0.02], [-1, 0, 0], [-0.5, 0, 0.03], [0, 0, 0.045], [0.5, 0, 0.03], [1, 0, 0], [1, 0.4, -0.02], [1, 1.1, -0.04], [1, 1.6, -0.45]]
    : [[-1, -0.45, -0.03], [-1, 0, 0], [-0.5, 0, 0.02], [0, 0, 0.03], [0.5, 0, 0.02], [1, 0, 0], [1, 0.45, -0.03]];
  const n = prof.length, pos = [], nor = [], aR = [], aL = [], aH = [], idx = [], s = {};
  const lift = opts.lift || 0.04;
  for (let m = 0; m <= M; m++) {
    const sd = Math.min(m * STEP, len - 1e-3);
    samp(sd, s);
    const hp = s.hp || PAVE;
    const up = new THREE.Vector3(-s.tx * (s.grade || 0), 1, -s.tz * (s.grade || 0)).normalize();
    for (let k = 0; k < n; k++) {
      const [sg, ex, yo] = prof[k], off = sg * hp + ex;
      const px = s.x + s.rx * off, pz = s.z + s.rz * off;
      pos.push(px, (opts.ground ? opts.ground(px, pz) : s.y) + lift + yo, pz);
      nor.push(up.x, up.y, up.z);
      aR.push(off, sd); aL.push(s.nf ?? 1, s.nb ?? 1, s.mark ?? 0, (s.edge ?? 0) + 4 * (s.sol ?? 0)); aH.push(hp);
    }
  }
  for (let m = 0; m < M; m++) for (let k = 0; k < n - 1; k++) { const a = m * n + k, b = a + 1, c = a + n, d = c + 1; idx.push(a, b, c, b, d, c); }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('aRoad', new THREE.Float32BufferAttribute(aR, 2));
  geo.setAttribute('aLn', new THREE.Float32BufferAttribute(aL, 4));
  geo.setAttribute('aHP', new THREE.Float32BufferAttribute(aH, 1));
  geo.setIndex(idx);
  const mat = opts.material || roadMaterial(T);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  return mesh;
}
let _roadMat = null;
export function roadMaterial(T) {
  if (_roadMat) return _roadMat;
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0, side: THREE.DoubleSide });
  _roadMat = mat;
  mat.customProgramCacheKey = () => 'road';
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.tAsA = { value: T.asphalt.alb }; sh.uniforms.tAsN = { value: T.asphalt.nrm }; sh.uniforms.tAsR = { value: T.asphalt.arm };
    sh.uniforms.tAlb = { value: T.alb }; sh.uniforms.tNrm = { value: T.nrm }; sh.uniforms.tArm = { value: T.arm };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aRoad; attribute vec4 aLn; attribute float aHP;\nvarying vec2 vRoad; varying vec3 vRW; varying vec4 vLn; varying float vHP;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRoad = aRoad; vLn = aLn; vHP = aHP;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvRW = (modelMatrix * vec4(transformed,1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uWet;\nvarying vec2 vRoad; varying vec3 vRW; varying vec4 vLn; varying float vHP;\nuniform sampler2D tAsA, tAsN, tAsR;\nuniform highp sampler2DArray tAlb; uniform highp sampler2DArray tNrm; uniform highp sampler2DArray tArm;\n' + GLSL_NOISE)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float x = vRoad.x, s = vRoad.y, ax = abs(x), hp = vHP;
        float nf = floor(vLn.x + 0.5), nb = floor(vLn.y + 0.5), mk = floor(vLn.z + 0.5), sol = step(3.5, vLn.w), edge = clamp(vLn.w - 4.0 * sol, 0.0, 1.0);
        float lw = (hp - 0.1) * 2.0 / max(nf + nb, 1.0);
        float c = mk == 1.0 ? -hp + 0.3 : (nb - nf) * 0.5 * lw;       // centre (yellow) line; one-way: left edge
        vec2 uvA = vRW.xz / 3.6, uvG = vRW.xz / 2.4;
        float edgeN = vnoise(vec2(s*0.35, x>0.0?3.0:9.0))*0.7 + vnoise(vec2(s*2.0, x))*0.3;
        float paveEdge = hp - 0.15 + edgeN*0.45 - smoothstep(0.75, 0.95, vnoise(vec2(s*0.6, x)))*0.25;
        float onPave = 1.0 - smoothstep(paveEdge-0.04, paveEdge+0.04, ax);
        // no visible tiling: two copies of the asphalt at offsets that change across the road (picked by a slow noise),
        // blended where they meet, plus a large rotated copy that varies the tone over tens of metres
        float kT = vnoise(uvA * 0.9 + 7.3) * 8.0, iT = floor(kT), fT = fract(kT);
        vec2 oA = sin(vec2(3.0, 7.0) * iT), oB = sin(vec2(3.0, 7.0) * (iT + 1.0));
        vec2 gx = dFdx(uvA), gy = dFdy(uvA);
        vec3 a1 = textureGrad(tAsA, uvA + oA, gx, gy).rgb, a2 = textureGrad(tAsA, uvA + oB, gx, gy).rgb;
        float wT = smoothstep(0.2, 0.8, fT - 0.1 * dot(a1 - a2, vec3(1.0)));
        vec3 aA = mix(a1, a2, wT);
        vec3 nA = mix(textureGrad(tAsN, uvA + oA, gx, gy).rgb, textureGrad(tAsN, uvA + oB, gx, gy).rgb, wT)*2.0-1.0;
        vec3 rA = mix(textureGrad(tAsR, uvA + oA, gx, gy).rgb, textureGrad(tAsR, uvA + oB, gx, gy).rgb, wT);
        vec2 uvBig = mat2(0.8, -0.6, 0.6, 0.8) * vRW.xz / 23.0;
        float bigL = dot(texture2D(tAsA, uvBig).rgb, vec3(0.3, 0.59, 0.11));
        aA *= 0.86 + 0.5 * bigL;
        vec3 aV = texture(tAlb, vec3(uvG, 3.0)).rgb, nV = texture(tNrm, vec3(uvG, 3.0)).rgb*2.0-1.0, rV = texture(tArm, vec3(uvG, 3.0)).rgb;
        // weathering: lighter worn wheel paths (two per lane), darker oil strip down each lane, sealed patches
        float lx = mod(x - c, lw) - 0.5 * lw;
        float wheel = exp(-pow((abs(lx) - 0.78)/0.42, 2.0)) * 2.0 * onPave;
        float oil = exp(-pow(lx/0.35, 2.0)) * 0.25;
        float patchN = mk > 2.5 ? 0.0 : smoothstep(0.66, 0.70, vnoise(vec2(x*0.3+3.0, s*0.04)));
        if (mk > 2.5) { wheel = 0.0; oil = 0.0; }
        vec3 pav = mix(aA, vec3(dot(aA, vec3(0.3,0.59,0.11))), 0.5) * 1.45 * vec3(1.0, 0.99, 0.95);
        pav *= 1.0 + wheel*0.1 - oil*0.8;
        pav = mix(pav, aA*0.55, patchN*0.8);
        pav *= 0.92 + 0.16*vnoise(vec2(x*0.5, s*0.05));
        vec3 col = mix(aV*0.78*vec3(1.02,0.99,0.93), pav, onPave);
        vec3 tn = mix(nV, nA, onPave);
        vec3 arm = mix(rV, rA, onPave);
        if (mk > 2.5) {
          // designed streets (Prosper's are concrete): light, even concrete with fine aggregate and slow stains, no cracks to repeat
          vec2 wp = vRW.xz, uf = mat2(0.6, -0.8, 0.8, 0.6) * wp / 1.3;
          vec2 fx = dFdx(uf), fy = dFdy(uf);
          float grain = dot(textureGrad(tAsA, uf + oA * 0.37, fx, fy).rgb, vec3(0.3, 0.59, 0.11));
          vec2 uf2 = mat2(0.8, 0.6, -0.6, 0.8) * wp / 0.55;
          float grain2 = dot(textureGrad(tAsA, uf2 + 0.31, dFdx(uf2), dFdy(uf2)).rgb, vec3(0.3, 0.59, 0.11));
          vec3 cc = s2l(vec3(0.62, 0.61, 0.585));
          cc *= 0.88 + 0.16 * vfbm(wp * 0.06);
          cc *= 0.95 + 0.07 * vnoise(wp * 0.7);
          cc *= 0.66 + 0.65 * grain + 0.55 * grain2;
          cc *= 1.0 - 0.10 * smoothstep(0.62, 0.8, vnoise(wp * 0.25 + 11.0));      // darker stains
          cc *= 1.0 - 0.06 * smoothstep(0.55, 0.75, vnoise(vec2(wp.x * 0.9, wp.y * 0.08) + 3.0));   // faint tyre streaks
          col = cc;
          tn = textureGrad(tAsN, uf2, dFdx(uf2), dFdy(uf2)).rgb * 2.0 - 1.0; tn.xy *= 0.6;
          arm = vec3(1.0, 0.86, 0.0);
        }
        float wob = (vnoise(vec2(s*0.05, 1.0))-0.5)*0.03;
        float wear = 0.55 + 0.45*vnoise(vec2(x*25.0, s*2.5)) * (0.6 + 0.4*aA.r*2.0);
        // yellow: double centre line on two-way roads, single left-edge line on one-way streets
        float dx = abs(x - c + wob);
        float yl = mk == 0.0 ? smoothstep(0.06,0.075,dx) * (1.0 - smoothstep(0.17,0.185,dx)) : mk == 1.0 ? 1.0 - smoothstep(0.05, 0.065, dx) : 0.0;
        col = mix(col, s2l(vec3(0.86,0.64,0.14))*mix(0.8,1.0,wear), yl*wear);
        // white: dashed lane lines between same-direction lanes, solid edge lines
        float wl = 0.0;
        if (mk < 1.5) {
          float kr = (x - c) / lw, kk = floor(kr + 0.5);
          bool lane = (kk >= 1.0 && kk <= nf - 1.0) || (mk == 0.0 && kk <= -1.0 && kk >= -(nb - 1.0));
          if (lane) wl = (1.0 - smoothstep(0.05, 0.065, abs(kr - kk) * lw)) * max(step(fract(s / 12.0), 0.25), sol);
          float eL = 1.0 - smoothstep(0.05, 0.065, abs(ax - (hp - 0.35)));
          wl = max(wl, edge * eL * (x > 0.0 || mk == 0.0 ? 1.0 : 0.0));
        }
        col = mix(col, s2l(vec3(0.85,0.85,0.82))*mix(0.75,1.0,wear), wl*wear*0.9);
        yl = max(yl, wl);
        diffuseColor.rgb = col * mix(1.0, arm.r, 0.6) * (1.0 - 0.42 * uWet);
        float roadRough = mix(0.95, max(arm.g, 0.8), onPave);
        roadRough = mix(roadRough, 0.6, yl) - patchN*0.06*onPave;
        vec3 roadN = normalize(vec3(tn.x, abs(tn.z)*2.5, -tn.y));`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        normal = normalize(normal + (viewMatrix * vec4(roadN.x, 0.0, roadN.z, 0.0)).xyz * 0.9);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        float puddle = uWet * smoothstep(0.55, 0.85, wheel * 0.6 + vnoise(vRW.xz * 0.35) * 0.6);
        roughnessFactor = mix(clamp(roadRough, 0.7, 1.0), mix(0.2, 0.04, puddle), uWet * 0.9);`);
  };
  return mat;
}

