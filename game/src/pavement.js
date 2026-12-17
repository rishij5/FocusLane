import * as THREE from 'three';
import ClipperLib from 'clipper-lib';
import { profileSampler, pointAt, roadY } from './network.js';

// One continuous pavement surface for the whole street network (no strips glued together).
//  1. every kept road becomes a polygon of its real width (lane changes and turn bays included),
//     with a round cap at each end so roads meeting at a node overlap fully;
//  2. all polygons are unioned into one area; medians come out as holes;
//  3. inside each junction the area is "closed" with the curb-return radius (dilate, then erode), which fills
//     the corners with real rounded curb returns;
//  4. slivers are removed, and the result is cut into 48 m pieces and triangulated so it follows the ground.
// Driveways and parking aisles only survive when they lead somewhere (a building, a parking lot, another street).

const S = 100;   // clipper works in integer centimetres
const P = (x, z) => ({ X: Math.round(x * S), Y: Math.round(z * S) });
// every input ring gets the same winding so overlaps add up instead of cancelling
const orient = (paths) => paths.map((p) => (ClipperLib.Clipper.Orientation(p) ? p : [...p].reverse()));
const union = (paths) => { const c = new ClipperLib.Clipper(), out = new ClipperLib.Paths(); c.AddPaths(paths, ClipperLib.PolyType.ptSubject, true); c.Execute(ClipperLib.ClipType.ctUnion, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero); return out; };
const clip = (subj, clp, type) => { const c = new ClipperLib.Clipper(), out = new ClipperLib.Paths(); c.AddPaths(subj, ClipperLib.PolyType.ptSubject, true); c.AddPaths(clp, ClipperLib.PolyType.ptClip, true); c.Execute(type, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero); return out; };
const offset = (paths, d) => { const co = new ClipperLib.ClipperOffset(2, 0.2 * S); co.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon); const out = new ClipperLib.Paths(); co.Execute(out, d * S); return out; };
const circle = (x, z, r, n = 20) => Array.from({ length: n }, (_, i) => P(x + Math.cos(i / n * Math.PI * 2) * r, z + Math.sin(i / n * Math.PI * 2) * r));

// which minor roads (service, driveways, parking aisles) are real connections
export function keepMinor(plan, D) {
  const targets = [];
  for (const b of D.buildings || []) { const c = b.pts.reduce((a, p) => [a[0] + p[0] / b.pts.length, a[1] + p[1] / b.pts.length], [0, 0]); targets.push(c); }
  for (const p of D.parking || []) for (const q of p.pts || p) targets.push(q);
  const G = new Map(); for (const t of targets) { const k = Math.floor(t[0] / 50) + ',' + Math.floor(t[1] / 50); if (!G.has(k)) G.set(k, []); G.get(k).push(t); }
  const near = (x, z, r) => { const gx = Math.floor(x / 50), gz = Math.floor(z / 50); for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const t of G.get((gx + a) + ',' + (gz + b)) || []) if (Math.hypot(t[0] - x, t[1] - z) < r) return true; return false; };
  // node -> attached chains
  const at = new Map(); for (const c of plan.chains) for (const id of [c.a, c.b]) { if (!at.has(id)) at.set(id, []); at.get(id).push(c); }
  const keep = new Set();
  for (const c of plan.chains) {
    if (c.internal) continue;
    if (!c.minor) { keep.add(c); continue; }
    const touchesStreet = [c.a, c.b].map((id) => (at.get(id) || []).some((o) => o !== c && !o.minor));
    const leadsSomewhere = c.pts.some((p, i) => i % 3 === 0 && near(p[0], p[1], 35));
    if ((touchesStreet[0] && touchesStreet[1]) || ((touchesStreet[0] || touchesStreet[1]) && (leadsSomewhere || c.len > 80))) keep.add(c);
  }
  // second pass: minor roads that connect to a kept minor road and lead somewhere
  for (let pass = 0; pass < 2; pass++) for (const c of plan.chains) {
    if (keep.has(c) || c.internal || !c.minor) continue;
    const linked = [c.a, c.b].some((id) => (at.get(id) || []).some((o) => o !== c && keep.has(o)));
    if (linked && (c.len > 80 || c.pts.some((p) => near(p[0], p[1], 30)))) keep.add(c);
  }
  return keep;
}

export function buildPavementArea(plan, keep, lots = [], pave = null) {
  const roads = [], minors = [];
  for (const c of plan.chains) {
    if (!keep.has(c)) continue;
    const samp = profileSampler(c), o = {}, L = [], R = [];
    const n = Math.max(2, Math.ceil(c.len / 1.5));
    for (let k = 0; k <= n; k++) {
      samp(c.len * k / n, o);
      const hw = c.minor ? Math.min(o.hp, 3.2) : o.hp;
      L.push(P(o.x - o.rx * hw, o.z - o.rz * hw)); R.push(P(o.x + o.rx * hw, o.z + o.rz * hw));
    }
    // pieces of ~24 m: one long outline of a road that loops back (a U-turn, a cul-de-sac) would enclose and pave its inside
    for (let a = 0; a < n; a += 16) { const b = Math.min(n, a + 17); (c.minor ? minors : roads).push([...R.slice(a, b + 1), ...L.slice(a, b + 1).reverse()]); }
    // round caps where roads meet: the junction centre is always fully paved
    for (const s of [0, c.len]) { samp(s, o); const hw = c.minor ? Math.min(o.hp, 3.2) : o.hp; (c.minor ? minors : roads).push(circle(o.x, o.z, hw)); }
  }
  let U = union(orient([...roads, ...minors]));   // raw rings only: oriented alike (results keep their holes)
  // parking lots join the pavement when a kept road reaches them
  const lotPaths = [];
  for (const L of lots) {
    const poly = orient([L.pts.map((q) => P(q[0], q[1]))]);
    if (clip(offset(poly, 6), U, ClipperLib.ClipType.ctIntersection).length) lotPaths.push(poly[0]);
  }
  if (lotPaths.length) { U = union([...U, ...lotPaths]); minors.push(...lotPaths); }
  // junctions: the planned junction outline (curb returns between the legs) joins the area
  // (a ring is kept only near its legs: clusters merged across a long median must not pave the median)
  const jr = [];
  for (const J of plan.junctions) {
    if (J.ring.length < 3 || J.ends.filter((f) => keep.has(f.e.c)).length < 2) continue;
    const discs = union(orient(J.ends.map((f) => circle(f.p0[0], f.p0[1], f.t + Math.max(f.hl, f.hr) + 3, 24))));
    jr.push(...clip(orient([J.ring.map((p) => P(p[0], p[1]))]), discs, ClipperLib.ClipType.ctIntersection));
  }
  U = union([...U, ...jr]);
  // no slivers or pin-holes
  U = offset(offset(U, -0.3), 0.3);
  U = offset(offset(U, 0.4), -0.4);
  // medians end in rounded noses, as poured: every hole (median, island) gets its corners rounded
  {
    const t0 = new ClipperLib.PolyTree(), c0 = new ClipperLib.Clipper();
    c0.AddPaths(U, ClipperLib.PolyType.ptSubject, true); c0.Execute(ClipperLib.ClipType.ctUnion, t0, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
    const holes = [];
    for (const e of ClipperLib.JS.PolyTreeToExPolygons(t0)) for (const h of e.holes) {
      const hp = orient([h]);
      // radius: about half the hole's narrowest width (largest inset that keeps something), capped
      // the largest radius that only rounds the ends: a radius wider than a narrow stretch would erase that stretch
      const area0 = Math.abs(hp.reduce((a, r) => a + ClipperLib.Clipper.Area(r), 0));
      let best = hp;
      for (const tr of [5, 3.5, 2.5, 1.6, 1.0]) {
        const op = offset(offset(hp, -tr), tr), a1 = Math.abs(op.reduce((a, r) => a + ClipperLib.Clipper.Area(r), 0));
        if (op.length && a1 > area0 * 0.97) { best = op; break; }
      }
      holes.push(...best);
    }
    const outers = []; for (const e of ClipperLib.JS.PolyTreeToExPolygons(t0)) outers.push(...orient([e.outer]));
    U = clip(union(outers), union(orient(holes)), ClipperLib.ClipType.ctDifference);
  }
  // where the road surface was cut straight out of the photo, that outline replaces the one built from the map
  if (pave) for (const a of pave.areas) {
    let cov = union(orient(a.coverage.map(([x0, z0, x1, z1]) => [P(x0, z0), P(x1, z0), P(x1, z1), P(x0, z1)])));
    if (a.exclude && a.exclude.length) cov = clip(cov, orient(a.exclude.map(([x, z, r]) => Array.from({ length: 32 }, (_, k) => P(x + r * Math.cos(k / 32 * 2 * Math.PI), z + r * Math.sin(k / 32 * 2 * Math.PI))))), ClipperLib.ClipType.ctDifference);
    // the photo outline: outer edges and holes (medians) as drawn, so even-odd
    const ring = new ClipperLib.Paths(), c0 = new ClipperLib.Clipper();
    c0.AddPaths(a.rings.map((r) => r.map((q) => P(q[0], q[1]))), ClipperLib.PolyType.ptSubject, true);
    c0.Execute(ClipperLib.ClipType.ctUnion, ring, ClipperLib.PolyFillType.pftEvenOdd, ClipperLib.PolyFillType.pftEvenOdd);
    U = union([...clip(U, cov, ClipperLib.ClipType.ctDifference), ...clip(ring, cov, ClipperLib.ClipType.ctIntersection)]);
  }
  const tree = new ClipperLib.PolyTree(), c = new ClipperLib.Clipper();
  c.AddPaths(U, ClipperLib.PolyType.ptSubject, true); c.Execute(ClipperLib.ClipType.ctUnion, tree, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  const ex = ClipperLib.JS.PolyTreeToExPolygons(tree);
  const minorArea = union(orient(minors));
  return { paths: U, ex, minorArea, lots: lotPaths.length, dbg: { roads, minors, jr } };
}

// point-in-area test: the rings are scan-converted once into a 0.5 m bit mask (even-odd), then each test is a lookup
export function areaTester(paths) {
  const C = 0.5;
  let x0 = 1e18, x1 = -1e18, z0 = 1e18, z1 = -1e18;
  for (const r of paths) for (const p of r) { x0 = Math.min(x0, p.X); x1 = Math.max(x1, p.X); z0 = Math.min(z0, p.Y); z1 = Math.max(z1, p.Y); }
  if (x0 > x1) return () => false;
  x0 = x0 / S - 1; z0 = z0 / S - 1; x1 = x1 / S + 1; z1 = z1 / S + 1;
  const W = Math.ceil((x1 - x0) / C), Hh = Math.ceil((z1 - z0) / C), words = Math.ceil(W / 32);
  const bits = new Uint32Array(words * Hh), rows = Array.from({ length: Hh }, () => []);
  for (const r of paths) for (let i = 0; i < r.length; i++) {
    const a = r[i], b = r[(i + 1) % r.length], az = a.Y / S, bz = b.Y / S, ax = a.X / S, bx = b.X / S;
    if (az === bz) continue;
    const lo = Math.min(az, bz), hi = Math.max(az, bz);
    for (let j = Math.max(0, Math.ceil((lo - z0) / C - 0.5)); j < Hh; j++) {
      const zc = z0 + (j + 0.5) * C; if (zc >= hi) break; if (zc < lo) continue;
      rows[j].push(ax + (bx - ax) * (zc - az) / (bz - az));
    }
  }
  for (let j = 0; j < Hh; j++) {
    const xs = rows[j]; if (!xs.length) continue; xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil((xs[k] - x0) / C - 0.5)), i1 = Math.min(W - 1, Math.floor((xs[k + 1] - x0) / C - 0.5));
      for (let i = i0; i <= i1; i++) bits[j * words + (i >> 5)] |= 1 << (i & 31);
    }
    rows[j] = null;
  }
  return (x, z) => {
    const i = Math.floor((x - x0) / C), j = Math.floor((z - z0) / C);
    if (i < 0 || j < 0 || i >= W || j >= Hh) return false;
    return (bits[j * words + (i >> 5)] >>> (i & 31) & 1) === 1;
  };
}

// triangulated surface, cut into 48 m pieces so it follows the ground; returns geometries keyed by 400 m tile
export function pavementGeometry(area, lift) {
  const PIECE = 48, out = new Map();
  let x0 = 1e18, x1 = -1e18, z0 = 1e18, z1 = -1e18;
  for (const r of area.paths) for (const p of r) { x0 = Math.min(x0, p.X); x1 = Math.max(x1, p.X); z0 = Math.min(z0, p.Y); z1 = Math.max(z1, p.Y); }
  x0 /= S; x1 /= S; z0 /= S; z1 /= S;
  // pieces only where pavement is: bucket rings by piece
  const cells = new Set();
  for (const r of area.paths) for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length], n = Math.ceil(Math.hypot(b.X - a.X, b.Y - a.Y) / S / 8) + 1; for (let k = 0; k <= n; k++) cells.add(Math.floor((a.X + (b.X - a.X) * k / n) / S / PIECE) + ',' + Math.floor((a.Y + (b.Y - a.Y) * k / n) / S / PIECE)); }
  // interior pieces (fully inside a big area) would be missed by the ring walk: add the cells between ring cells per row
  const rows = new Map(); for (const k of cells) { const [a, b] = k.split(',').map(Number); if (!rows.has(b)) rows.set(b, []); rows.get(b).push(a); }
  for (const [b, list] of rows) { list.sort((p, q) => p - q); for (let i = 0; i < list.length - 1; i++) for (let a = list[i] + 1; a < list[i + 1]; a++) cells.add(a + ',' + b); }
  // the area is first cut into 384 m blocks (once each, with only the rings that reach the block),
  // then every 48 m piece is cut from its block: no clip ever sees the whole network
  const BLK = 384, blockCache = new Map();
  const blockPaths = (ba, bb) => {
    const k = ba + ',' + bb; if (blockCache.has(k)) return blockCache.get(k);
    const x0 = ba * BLK, x1 = x0 + BLK, z0 = bb * BLK, z1 = z0 + BLK;
    const subj = area.paths.filter((r, ri) => { const bx = boxes[ri]; return bx[1] >= x0 && bx[0] <= x1 && bx[3] >= z0 && bx[2] <= z1; });
    const sq = [[P(x0 - 1, z0 - 1), P(x1 + 1, z0 - 1), P(x1 + 1, z1 + 1), P(x0 - 1, z1 + 1)]];
    const out = subj.length ? clip(subj, sq, ClipperLib.ClipType.ctIntersection) : [];
    blockCache.set(k, out); return out;
  };
  const boxes = area.paths.map((r) => { let a0 = 1e18, a1 = -1e18, b0 = 1e18, b1 = -1e18; for (const p of r) { a0 = Math.min(a0, p.X); a1 = Math.max(a1, p.X); b0 = Math.min(b0, p.Y); b1 = Math.max(b1, p.Y); } return [a0 / S, a1 / S, b0 / S, b1 / S]; });
  for (const key of cells) {
    const [a, b] = key.split(',').map(Number);
    const sq = [[P(a * PIECE, b * PIECE), P((a + 1) * PIECE, b * PIECE), P((a + 1) * PIECE, (b + 1) * PIECE), P(a * PIECE, (b + 1) * PIECE)]];
    const subj = blockPaths(Math.floor(a * PIECE / BLK), Math.floor(b * PIECE / BLK));
    if (!subj.length) continue;
    const tree = new ClipperLib.PolyTree(), c = new ClipperLib.Clipper();
    c.AddPaths(subj, ClipperLib.PolyType.ptSubject, true); c.AddPaths(sq, ClipperLib.PolyType.ptClip, true);
    c.Execute(ClipperLib.ClipType.ctIntersection, tree, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
    const ex = ClipperLib.JS.PolyTreeToExPolygons(tree);
    if (!ex.length) continue;
    const pos = [], idx = [];
    for (const e of ex) {
      const dens = (ring) => { const o = []; for (let i = 0; i < ring.length; i++) { const p = ring[i], q = ring[(i + 1) % ring.length], d = Math.hypot(q.X - p.X, q.Y - p.Y) / S, n = Math.max(1, Math.ceil(d / 4)); for (let k = 0; k < n; k++) o.push(new THREE.Vector2((p.X + (q.X - p.X) * k / n) / S, (p.Y + (q.Y - p.Y) * k / n) / S)); } return o; };
      const outer = dens(e.outer), holes = e.holes.map(dens);
      if (outer.length < 3) continue;
      const tris = THREE.ShapeUtils.triangulateShape(outer, holes);
      const all = [outer, ...holes].flat(), base = pos.length / 3;
      for (const v of all) pos.push(v.x, roadY(v.x, v.y) + lift, v.y);
      for (const t of tris) {
        const A = all[t[0]], B = all[t[1]], C = all[t[2]];
        const up = (C.x - A.x) * (B.y - A.y) - (C.y - A.y) * (B.x - A.x) > 0;   // y-up normal
        if (up) idx.push(base + t[0], base + t[1], base + t[2]); else idx.push(base + t[0], base + t[2], base + t[1]);
      }
    }
    if (!idx.length) continue;
    const g = new THREE.BufferGeometry(), n = pos.length / 3;
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const aR = new Float32Array(n * 2), aL = new Float32Array(n * 4), aH = new Float32Array(n).fill(30);
    for (let i = 0; i < n; i++) { aR[i * 2] = 0; aR[i * 2 + 1] = pos[i * 3 + 2] * 0.7 + pos[i * 3] * 0.3; aL[i * 4] = 1; aL[i * 4 + 1] = 1; aL[i * 4 + 2] = 3; }
    g.setAttribute('aRoad', new THREE.BufferAttribute(aR, 2)); g.setAttribute('aLn', new THREE.BufferAttribute(aL, 4)); g.setAttribute('aHP', new THREE.BufferAttribute(aH, 1));
    g.setIndex(idx); g.computeVertexNormals();
    const tk = Math.floor(a * PIECE / 400) + ',' + Math.floor(b * PIECE / 400);
    if (!out.has(tk)) out.set(tk, []); out.get(tk).push(g);
  }
  return out;
}

// boundary rings of the area, densified, with the outward direction (away from pavement) at each point
export function boundaryRows(area, isPaved, step = 2) {
  const rings = [];
  for (const e of area.ex) for (const [ring, hole] of [[e.outer, false], ...e.holes.map((h) => [h, true])]) {
    const pts = [];
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i], q = ring[(i + 1) % ring.length], d = Math.hypot(q.X - p.X, q.Y - p.Y) / S, n = Math.max(1, Math.ceil(d / step));
      for (let k = 0; k < n; k++) pts.push([(p.X + (q.X - p.X) * k / n) / S, (p.Y + (q.Y - p.Y) * k / n) / S]);
    }
    if (pts.length < 3) continue;
    const rows = pts.map((p, i) => {
      const a = pts[(i - 1 + pts.length) % pts.length], b = pts[(i + 1) % pts.length];
      let tx = b[0] - a[0], tz = b[1] - a[1]; const L = Math.hypot(tx, tz) || 1; tx /= L; tz /= L;
      return { x: p[0], z: p[1], nx: tz, nz: -tx };
    });
    // orientation: flip if the normal points into the pavement (test a few points, majority vote)
    let votes = 0; for (let i = 0; i < rows.length; i += Math.max(1, Math.floor(rows.length / 9))) { const r = rows[i]; votes += (isPaved(r.x + r.nx * 1.2, r.z + r.nz * 1.2) ? -1 : 1) + (isPaved(r.x - r.nx * 1.2, r.z - r.nz * 1.2) ? 1 : -1); }
    if (votes < 0) for (const r of rows) { r.nx = -r.nx; r.nz = -r.nz; }
    rings.push({ rows, hole });
  }
  return rings;
}
