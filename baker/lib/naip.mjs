// Road geometry from USDA NAIP aerial photos (public domain, 60 cm, 4 bands: red, green, blue, near-infrared).
//
// For every drivable OSM way we cut cross-sections through the photo every few metres and find the band of
// pavement around the mapped line: pavement is grey (low colour saturation) and carries no vegetation
// (low NDVI from the near-infrared band); grass, trees and bare dirt fail one of the two tests.
// Each cross-section gives the measured pavement centre and width. Robust filtering along the way turns those into
//   - a lateral correction for each OSM node (where the road really is),
//   - a measured pavement width per way (fl:width) and a confidence (fl:conf).
// The photos themselves can be shifted by a few metres, so corrections are measured relative to the local average
// shift of all roads in the same area (OSM is assumed right on average, NAIP right in relative terms).
import { fromArrayBuffer } from 'geotiff';
import { PNG } from 'pngjs';

const UA = 'FocusLane-route-baker/0.1 (https://github.com/rishij5/FocusLane)';
// newest statewide NAIP first (Texas is flown every two years); fall back to 2022
const SERVICES = ['NAIP24_NCCIR_60cm', 'NAIP24_NCCIR_60cm_TX', 'NAIP22_NCCIR_60cm'].map((n) => `https://imagery.geographic.texas.gov/server/rest/services/NAIP/${n}/ImageServer`);
let SERVICE = null;
export async function pickService() {
  if (SERVICE) return SERVICE;
  for (const u of SERVICES) {
    try { const r = await fetch(`${u}?f=json`, { headers: { 'User-Agent': UA } }); if (r.ok) { const j = await r.json(); if (!j.error && j.bandCount >= 4) { SERVICE = u; console.log(`  naip: using ${u.split('/').slice(-2, -1)[0]}`); return u; } } } catch (e) {}
  }
  SERVICE = SERVICES[SERVICES.length - 1]; return SERVICE;
}
const RES = 0.5;          // metres per sample in our tiles (NAIP is 0.6 m)
const TILE = 500;         // metres per tile side

async function retry(fn, tries = 4) {
  let err;
  for (let i = 0; i < tries; i++) { try { return await fn(); } catch (e) { err = e; console.warn(`  naip retry ${i + 1}: ${e.message}`); await new Promise((r) => setTimeout(r, 3000 * (i + 1))); } }
  throw err;
}
export async function fetchNaip(minLon, minLat, maxLon, maxLat, w, h) {
  const q = new URLSearchParams({ bbox: `${minLon},${minLat},${maxLon},${maxLat}`, bboxSR: '4326', imageSR: '4326', size: `${w},${h}`, format: 'tiff', pixelType: 'U8', interpolation: 'RSP_BilinearInterpolation', f: 'image' });
  return retry(async () => {
    const r = await fetch(`${await pickService()}/exportImage?${q}`, { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`NAIP HTTP ${r.status}`);
    const ct = r.headers.get('content-type') || '';
    if (!/tiff|octet/.test(ct)) throw new Error(`NAIP returned ${ct}: ${(await r.text()).slice(0, 200)}`);
    const buf = new Uint8Array(await r.arrayBuffer());
    const tif = await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)), img = await tif.getImage();
    const bands = await img.readRasters();
    if (bands.length < 4) throw new Error(`NAIP: expected 4 bands, got ${bands.length}`);
    // the server may widen the box to keep pixels square: always use the extent it actually returned
    let bbox = [minLon, minLat, maxLon, maxLat];
    try { const b = img.getBoundingBox(); if (b && b.length === 4 && Math.abs(b[0] - minLon) < 0.01) bbox = b; } catch (e) {}
    return { bands: bands.slice(0, 4), bbox, w: img.getWidth(), h: img.getHeight() };
  });
}

// ---------------- image store in the local frame ----------------
export function makeImageStore(F, fetchTile = fetchNaip) {
  const tiles = new Map(), N = Math.round(TILE / RES);
  const key = (i, k) => i + ',' + k;
  return {
    tiles, N,
    async ensure(i, k) {
      const id = key(i, k); if (tiles.has(id)) return;
      const x0 = i * TILE, z0 = k * TILE;
      // lat/lon box of the tile (z points south)
      const [latN, lonW] = F.ll(x0 - 4, z0 - 4), [latS, lonE] = F.ll(x0 + TILE + 4, z0 + TILE + 4);
      // square pixels in degrees, so the server has no reason to change the box
      const w = Math.round((TILE + 8) / RES), h = Math.round(w * (latN - latS) / (lonE - lonW));
      const T = await fetchTile(lonW, latS, lonE, latN, w, h);
      tiles.set(id, T);
    },
    // bilinear sample -> [r, g, b, nir] or null outside fetched tiles
    at(x, z, out) {
      const i = Math.floor(x / TILE), k = Math.floor(z / TILE), T = tiles.get(key(i, k)); if (!T) return null;
      const [lat, lon] = F.ll(x, z), [w0, s0, e0, n0] = T.bbox, W = T.w, Hh = T.h, B = T.bands;
      const fx = (lon - w0) / (e0 - w0) * W - 0.5, fz = (n0 - lat) / (n0 - s0) * Hh - 0.5;
      if (fx < 0 || fz < 0 || fx > W - 1 || fz > Hh - 1) return null;
      const px = Math.min(W - 2, Math.floor(fx)), pz = Math.min(Hh - 2, Math.floor(fz));
      const ax = fx - px, az = fz - pz;
      for (let b = 0; b < 4; b++) {
        const A = B[b], q = pz * W + px;
        out[b] = (A[q] * (1 - ax) + A[q + 1] * ax) * (1 - az) + (A[q + W] * (1 - ax) + A[q + W + 1] * ax) * az;
      }
      return out;
    },
    // a tile as an RGBA PNG (alpha = near-infrared) plus its box, for tuning offline
    sample(i, k) { const T = tiles.get(key(i, k)); if (!T) return null; const img = new PNG({ width: T.w, height: T.h }); for (let q = 0; q < T.w * T.h; q++) for (let b = 0; b < 4; b++) img.data[q * 4 + b] = T.bands[b][q]; return { png: PNG.sync.write(img), bbox: T.bbox, w: T.w, h: T.h }; },
  };
}

// ---------------- classification ----------------
// 1 = pavement, 0 = not. Paint and cracks are pavement too (grey or bright), shadows are uncertain (-1).
function paved(px) {
  const [r, g, b, n] = px;
  const lum = (r + g + b) / 3, mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  const ndvi = (n - r) / (n + r + 1e-3), sat = (mx - mn) / (mx + 1e-3);
  if (lum < 38) return -1;                         // deep shadow: no evidence
  if (ndvi > 0.16) return 0;                       // living plants
  if (sat > 0.28 && ndvi > 0.02) return 0;         // brown dirt, dry grass
  if (sat > 0.36) return 0;
  return 1;
}

const DRIVE_SKIP = new Set(['service', 'track', 'path', 'footway', 'cycleway', 'pedestrian', 'steps', 'construction']);
const expectHalf = (t) => {
  const ow = t.oneway === 'yes' || t.oneway === '-1' || (t.highway || '').endsWith('_link');
  const lanes = parseInt(String(t.lanes || (ow ? 2 : 2)).split(';')[0], 10) || 2;
  const turns = (t['turn:lanes'] || t['turn:lanes:forward'] || '').split('|').filter(Boolean).length;
  return Math.max(lanes, turns) * 3.5 / 2 + 0.5;
};

// ---------------- the main pass ----------------
export async function measureRoads(F, net, opts = {}) {
  const store = opts.store || makeImageStore(F, opts.fetchTile);
  const nodes = net.nodes, ways = net.ways.filter((w) => !DRIVE_SKIP.has(w.t.highway));
  const deg = new Map();
  for (const w of net.ways) w.nds.forEach((id, i) => deg.set(id, (deg.get(id) || 0) + (i === 0 || i === w.nds.length - 1 ? 1 : 2)));
  const isJunction = (id) => (deg.get(id) || 0) >= 3;

  // fetch every tile a road passes through
  const need = new Set();
  for (const w of ways) for (const id of w.nds) { const p = nodes[id]; if (!p) continue; for (const dx of [-40, 0, 40]) for (const dz of [-40, 0, 40]) need.add(Math.floor((p[0] + dx) / TILE) + ',' + Math.floor((p[1] + dz) / TILE)); }
  const list = [...need].map((s) => s.split(',').map(Number));
  console.log(`  naip: ${list.length} tiles of ${TILE} m`);
  let done = 0;
  if (!opts.store) for (const [i, k] of list) { await store.ensure(i, k); if (++done % 10 === 0) console.log(`    ${done}/${list.length}`); }

  // cross-sections
  const px = [0, 0, 0, 0], STEP = 4;
  const results = [];   // per way: stations [{x, z, nx, nz, off, w, ok}]
  const absent = [];    // ways the photo does not show (newer than the photo)
  for (const w of ways) {
    const pts = w.nds.map((id) => nodes[id]).filter(Boolean); if (pts.length < 2) continue;
    const hwE = expectHalf(w.t), span = Math.max(14, hwE + 12);
    const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const L = cum[cum.length - 1]; if (L < 12) continue;
    // this road's own pavement colour: median of the photo along the mapped line (OSM is right to a few metres,
    // and the middle of a road is pavement far more often than not). Concrete and asphalt both work this way.
    const samples = [[], [], [], []];
    for (let s = 2; s <= L - 2; s += 2) {
      let i = 0; while (i < pts.length - 2 && cum[i + 1] < s) i++;
      const f = (s - cum[i]) / Math.max(1e-6, cum[i + 1] - cum[i]);
      const q = store.at(pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f, px);
      if (q) for (let b = 0; b < 4; b++) samples[b].push(q[b]);
    }
    if (samples[0].length < 6) continue;
    const medOf = (a) => { const b = [...a].sort((p, q) => p - q); return b[b.length >> 1]; };
    const model = samples.map(medOf), spread = samples.map((a, b) => Math.max(10, 1.4826 * medOf(a.map((v) => Math.abs(v - model[b])))));
    const mNdvi = (model[3] - model[0]) / (model[3] + model[0] + 1e-3);
    const mSat = (Math.max(model[0], model[1], model[2]) - Math.min(model[0], model[1], model[2])) / (Math.max(model[0], model[1], model[2]) + 1e-3);
    // pavement in NAIP is grey with negative NDVI; a mapped road over dirt or crops was built after the photo was taken
    if (mNdvi > -0.05 || mSat > 0.18) { absent.push(w); continue; }
    if (process.env.NAIP_DEBUG) { const mx = Math.max(model[0], model[1], model[2]), mn = Math.min(model[0], model[1], model[2]); console.log('model', w.id, w.t.highway, w.t.name, model.map(Math.round).join(','), 'ndvi', mNdvi.toFixed(2), 'sat', ((mx - mn) / mx).toFixed(2)); }
    const pav = (q) => {
      let d = 0; for (let b = 0; b < 4; b++) d = Math.max(d, Math.abs(q[b] - model[b]) / spread[b]);
      if (d < 2.2) return 1;
      const ndvi = (q[3] - q[0]) / (q[3] + q[0] + 1e-3), lum = (q[0] + q[1] + q[2]) / 3, mlum = (model[0] + model[1] + model[2]) / 3;
      if (ndvi < mNdvi + 0.05 && lum > mlum * 1.25) return 1;  // paint, fresh patches: brighter, no plants
      if (lum < 38) return -1;                                  // shadow: no evidence
      return 0;
    };
    const st = [];
    for (let s = 2; s <= L - 2; s += STEP) {
      let i = 0; while (i < pts.length - 2 && cum[i + 1] < s) i++;
      const f = (s - cum[i]) / Math.max(1e-6, cum[i + 1] - cum[i]);
      const x = pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, z = pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f;
      // skip near junctions: pavement spreads out there
      const nearJ = w.nds.some((id, q) => isJunction(id) && Math.abs(cum[Math.min(q, cum.length - 1)] - s) < Math.max(18, hwE + 10));
      let tx = pts[i + 1][0] - pts[i][0], tz = pts[i + 1][1] - pts[i][1]; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      const nx = -tz, nz = tx;   // right of the way's direction
      const row = { x, z, nx, nz, s, ok: false };
      st.push(row);
      if (nearJ) continue;
      // profile, averaged over 3 lines 1 m apart along the road to beat paint and cracks
      const M = Math.round(span / RES), prof = new Float32Array(2 * M + 1);
      let any = false;
      for (let j = -M; j <= M; j++) {
        let acc = 0, cnt = 0;
        for (const a of [-1, 0, 1]) {
          const q = store.at(x + nx * j * RES + tx * a, z + nz * j * RES + tz * a, px); if (!q) continue;
          const c = pav(q); if (c >= 0) { acc += c; cnt++; }
        }
        prof[j + M] = cnt ? acc / cnt : 0.5; any = any || cnt > 0;
      }
      if (!any) continue;
      // runs of pavement (fraction >= .5), bridging gaps up to 1.5 m
      const runs = []; let a = -1, gap = 0;
      for (let j = 0; j <= 2 * M; j++) {
        if (prof[j] >= 0.5) { if (a < 0) a = j; gap = 0; }
        else if (a >= 0) { gap++; if (gap * RES > 0.8) { runs.push([a, j - gap]); a = -1; gap = 0; } }
      }
      if (a >= 0) runs.push([a, 2 * M - gap]);
      // the run that covers the mapped line best; it must not run off the window (open pavement)
      let best = null, bs = -1e9;
      for (const [r0, r1] of runs) {
        const o0 = (r0 - M) * RES, o1 = (r1 - M) * RES, wid = o1 - o0 + RES;
        if (wid < 2.4) continue;
        const cover = Math.max(0, Math.min(o1, hwE) - Math.max(o0, -hwE));
        const score = cover - 0.4 * Math.abs((o0 + o1) / 2);
        if (score > bs) { bs = score; best = [o0 - RES / 2, o1 + RES / 2, r0, r1]; }
      }
      if (!best) continue;
      const [o0, o1, r0, r1] = best, wid = o1 - o0 - 0.4;   // run ends sit half a sample outside the true edge on average
      if (r0 <= 1 || r1 >= 2 * M - 1) continue;                   // pavement reaches the edge of the window: a lot or junction
      if (wid < hwE * 2 * 0.45 || wid > hwE * 2 * 2.2) continue;   // implausible for this road
      // edges must be sharp: clear non-pavement on both sides
      const side = (j0, dir) => { let c = 0, n = 0; for (let q = 1; q <= 6; q++) { const j = j0 + dir * q; if (j < 0 || j > 2 * M) continue; c += prof[j]; n++; } return n ? c / n : 1; };
      if (side(r0, -1) > 0.35 || side(r1, 1) > 0.35) continue;
      row.off = (o0 + o1) / 2; row.w = wid; row.ok = true;
    }
    results.push({ w, pts, cum, L, st, hwE });
  }

  // tile-wise registration: the average offset vector of all roads in an area is the photo's own shift
  const reg = new Map();
  for (const R of results) for (const r of R.st) if (r.ok) {
    const k = Math.floor(r.x / 1000) + ',' + Math.floor(r.z / 1000);
    if (!reg.has(k)) reg.set(k, { sxx: 0, sxz: 0, szz: 0, bx: 0, bz: 0, n: 0 });
    const g = reg.get(k);
    g.sxx += r.nx * r.nx; g.sxz += r.nx * r.nz; g.szz += r.nz * r.nz; g.bx += r.nx * r.off; g.bz += r.nz * r.off; g.n++;
  }
  for (const [, g] of reg) {   // least squares translation (dx, dz) with off ~ n . d; ridge keeps it bounded
    const a = g.sxx + 1, b = g.sxz, c = g.szz + 1, det = a * c - b * b;
    g.dx = (c * g.bx - b * g.bz) / det; g.dz = (a * g.bz - b * g.bx) / det;
  }
  const regAt = (x, z) => reg.get(Math.floor(x / 1000) + ',' + Math.floor(z / 1000)) || { dx: 0, dz: 0 };

  // per way: robust along-road filter, node shifts, measured width
  const shift = new Map();   // node -> [sx, sz, weight]
  const wayInfo = [];
  let tot = 0, okN = 0; const offs = [];
  for (const R of results) {
    const S = R.st; tot += S.length;
    const ok = S.filter((r) => r.ok);
    if (ok.length < 4 || ok.length < S.length * 0.25) { wayInfo.push({ w: R.w, conf: ok.length / Math.max(1, S.length) }); continue; }
    for (const r of ok) { const g = regAt(r.x, r.z); r.rel = r.off - (r.nx * g.dx + r.nz * g.dz); }
    // median over a 9-station window; drop stations far from it
    const med = (a) => { const b = [...a].sort((p, q) => p - q); return b[b.length >> 1]; };
    const good = [];
    for (let i = 0; i < ok.length; i++) {
      const win = ok.slice(Math.max(0, i - 4), i + 5).map((r) => r.rel), m = med(win);
      if (Math.abs(ok[i].rel - m) < 1.0) good.push(ok[i]);
    }
    if (good.length < 4) { wayInfo.push({ w: R.w, conf: good.length / S.length }); continue; }
    okN += good.length;
    const width = med(good.map((r) => r.w));
    const conf = Math.min(1, good.length / S.length / 0.6);
    // offset at each node: weighted mean of nearby good stations (Gaussian, 20 m)
    R.w.nds.forEach((id, q) => {
      const s = R.cum[Math.min(q, R.cum.length - 1)];
      let a = 0, wt = 0;
      for (const r of good) { const d = r.s - s; const k = Math.exp(-(d * d) / (2 * 20 * 20)); a += r.rel * k; wt += k; }
      if (wt < 0.3) return;
      const off = Math.max(-5, Math.min(5, a / wt));
      // node normal: average of the neighbouring segment normals
      const p = R.pts[q], pa = R.pts[Math.max(0, q - 1)], pb = R.pts[Math.min(R.pts.length - 1, q + 1)];
      let tx = pb[0] - pa[0], tz = pb[1] - pa[1]; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      const e = shift.get(id) || [0, 0, 0]; const ww = Math.min(1, wt) * conf;
      e[0] += -tz * off * ww; e[1] += tx * off * ww; e[2] += ww; shift.set(id, e);
      if (p) offs.push(Math.abs(off));
    });
    wayInfo.push({ w: R.w, width, conf, n: good.length });
  }
  offs.sort((a, b) => a - b);
  const stats = {
    source: SERVICE ? SERVICE.split('/').slice(-2, -1)[0] : 'offline',
    ways: results.length, stations: tot, accepted: okN,
    medianShift: offs.length ? +offs[offs.length >> 1].toFixed(2) : 0, p90Shift: offs.length ? +offs[Math.floor(offs.length * 0.9)].toFixed(2) : 0,
    registration: [...reg.entries()].map(([k, g]) => [k, +g.dx.toFixed(2), +g.dz.toFixed(2), g.n]),
  };
  stats.absent = absent.length;
  for (const w of absent) wayInfo.push({ w, conf: 0, absent: true });
  return { store, shift, wayInfo, results, stats, regAt };
}

// Apply: move nodes (junction nodes take the average of their roads) and tag ways with what was measured.
export function applyMeasurements(net, M) {
  const moved = {};
  for (const [id, [sx, sz, w]] of M.shift) {
    if (w <= 0 || !net.nodes[id]) continue;
    const dx = sx / w, dz = sz / w;
    net.nodes[id][0] = +(net.nodes[id][0] + dx).toFixed(2); net.nodes[id][1] = +(net.nodes[id][1] + dz).toFixed(2);
    moved[id] = [dx, dz];
  }
  for (const I of M.wayInfo) {
    if (I.width) { I.w.t['fl:width'] = I.width.toFixed(1); }
    I.w.t['fl:conf'] = I.conf.toFixed(2);
    if (I.absent) I.w.t['fl:naip'] = 'absent';
  }
  return moved;
}

// ---------------- check images: photo with mapped (red) and measured (green) centre lines ----------------
export function checkImage(M, net, origNodes, cx, cz, size = 220, scale = 2) {
  const W = Math.round(size * scale), img = new PNG({ width: W, height: W });
  const px = [0, 0, 0, 0];
  for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) {
    const x = cx - size / 2 + i / scale, z = cz - size / 2 + j / scale, g = M.regAt(x, z), q = M.store.at(x + g.dx, z + g.dz, px), o = (j * W + i) * 4;   // photo moved onto the map frame
    img.data[o] = q ? q[0] : 40; img.data[o + 1] = q ? q[1] : 40; img.data[o + 2] = q ? q[2] : 40; img.data[o + 3] = 255;
  }
  const put = (x, z, c) => {
    const i = Math.round((x - cx + size / 2) * scale), j = Math.round((z - cz + size / 2) * scale);
    for (let a = -1; a <= 0; a++) for (let b = -1; b <= 0; b++) { const ii = i + a, jj = j + b; if (ii < 0 || jj < 0 || ii >= W || jj >= W) continue; const o = (jj * W + ii) * 4; img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; }
  };
  const line = (a, b, c) => { const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) * scale) + 1; for (let k = 0; k <= n; k++) put(a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n, c); };
  for (const w of net.ways) {
    if (DRIVE_SKIP.has(w.t.highway)) continue;
    for (let k = 0; k < w.nds.length - 1; k++) {
      const a0 = origNodes[w.nds[k]], b0 = origNodes[w.nds[k + 1]], a1 = net.nodes[w.nds[k]], b1 = net.nodes[w.nds[k + 1]];
      if (a0 && b0) line(a0, b0, [255, 40, 40]);
      if (a1 && b1) line(a1, b1, [40, 255, 80]);
    }
  }
  // measured pavement edges as yellow dots
  for (const R of M.results) for (const r of R.st) if (r.ok) {
    const g = M.regAt(r.x, r.z), c0 = r.off - r.w / 2, c1 = r.off + r.w / 2;
    for (const o of [c0, c1]) put(r.x + r.nx * o - g.dx, r.z + r.nz * o - g.dz, [255, 220, 0]);
  }
  return PNG.sync.write(img);
}
