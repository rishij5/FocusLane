import ClipperLib from 'clipper-lib';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { buildRoadMesh, roadMaterial, heightAt, baseHeight, groundColor, H, HALF, CELL, RES } from './world.js';
import { pavementGeometry, areaTester, boundaryRows } from './pavement.js';

// Lane-accurate street network from map data (M2, steps 1-2).
// 1. Roads are split into "chains" between junctions; every chain vertex carries its lane layout
//    (lanes each way, one-way, turn bays) and the ribbon widens/narrows smoothly where lanes change.
// 2. Junctions closer than ~30 m (both halves of a divided road) are merged; each junction becomes one
//    paved polygon with curb returns, and every chain is cut back to the polygon's edge.

const LW = 3.4;
const MAJOR = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);
const MINOR = new Set(['service', 'track', 'living_street']);
const cls = (h) => (h || '').replace('_link', '');

function laneProfile(t, fw) {
  const h = t.highway, ow = t.oneway === 'yes' || t.oneway === '1' || t.oneway === '-1' || h === 'motorway' || (h || '').endsWith('_link') && t.oneway !== 'no';
  const def = ow ? (['motorway', 'trunk', 'primary'].includes(cls(h)) ? 2 : 1) : (h === 'service' ? 1 : 2);
  const n = parseInt(String(t.lanes || def).split(';')[0], 10) || def;
  const turnsOf = (v) => (v ? v.split('|') : []);
  let nf, nb, tf, tb;
  if (ow) { tf = turnsOf(t['turn:lanes'] || t['turn:lanes:forward']); nf = Math.max(n, tf.length); nb = 0; tb = []; if (t.oneway === '-1') fw = !fw; }
  else {
    nf = parseInt(t['lanes:forward'], 10); nb = parseInt(t['lanes:backward'], 10);
    const both = parseInt(t['lanes:both_ways'], 10) || 0;
    if (!(nf > 0 && nb > 0)) { nf = Math.max(1, Math.floor((n - both) / 2)); nb = Math.max(1, n - both - nf); }
    tf = turnsOf(t['turn:lanes:forward']); tb = turnsOf(t['turn:lanes:backward']);
    if (tf.length > nf) nf = tf.length; if (tb.length > nb) nb = tb.length;
    if (!fw) { [nf, nb] = [nb, nf]; [tf, tb] = [tb, tf]; }
  }
  // left-turn-only lanes (a bay) sit to the left of the through lanes: keep the through lanes where they were
  const leftOnly = (arr) => arr.filter((v) => /left/.test(v) && !/through/.test(v)).length;
  const kL = ow ? leftOnly(tf) : 0;
  const major = MAJOR.has(cls(h));
  const width = parseFloat(t.width), meas = parseFloat(t['fl:width']), conf = parseFloat(t['fl:conf']) || 0;
  // pavement measured on aerial photos wins; with no lane count tagged, lanes follow from the measured width
  if (meas > 3 && conf >= 0.35 && !t.lanes && !(t['turn:lanes'] || t['turn:lanes:forward'])) {
    const n2 = Math.max(1, Math.round(meas / 3.6));
    if (ow) nf = n2; else if (n2 >= 2) { nf = Math.max(1, Math.floor(n2 / 2)); nb = Math.max(1, n2 - nf); if (!fw) [nf, nb] = [nb, nf]; }
  }
  let hw = (nf + nb) * LW / 2 + (major ? 0.3 : 0.1);
  // the photo measurement refines the width but cannot overrule the lane count (it can catch a dirt median or an unbuilt twin)
  if (meas > 3 && conf >= 0.35) hw = Math.max(hw * 0.88, Math.min(hw * 1.2, meas / 2));
  else if (width > 3 && !(t['turn:lanes'] || t['turn:lanes:forward'])) hw = Math.max(hw * 0.85, Math.min(hw * 1.3, width / 2));
  if (h === 'service') hw = Math.min(hw, 2.8);
  // OSM draws a carriageway down its middle (turn bays included) unless placement says otherwise
  // a turn bay is cut in beside the through lanes (left bays into the median): the through lanes stay where they were,
  // so the outside edge runs straight past the bay as it does on the street
  const kR = ow ? tf.filter((v) => /right/.test(v) && !/through/.test(v)).length : 0;
  let sh = ow && tf.length > 1 ? (kR - kL) * LW / 2 : 0; const pl = t.placement;
  if (pl && ow) { const m = /^(left_of|right_of|middle_of):(\d+)/.exec(pl); if (m) { const k = +m[2], off = m[1] === 'left_of' ? k - 1 : m[1] === 'right_of' ? k : k - 0.5; sh = ((nf + nb) / 2 - off) * LW * (fw ? 1 : -1); } }
  return { nf, nb, ow: ow ? 1 : 0, hw, sh, mark: ['service', 'residential', 'unclassified', 'living_street'].includes(h) ? 2 : ow ? 1 : 0, edge: major ? 1 : 0, major, cls: h, kL, tf, tb, rev: ow && !fw, tagLanes: !!t.lanes || tf.length > 0 };
}

export function planNetwork(net, trace = null) {
  const P = new Map(Object.entries(net.nodes).map(([id, v]) => [id, v]));
  const xy = (id) => P.get(id);
  // segment ends per node
  const deg = new Map(), segs = new Map();   // node -> [{other, way, fw}]
  for (const w of net.ways) {
    for (let i = 0; i < w.nds.length - 1; i++) {
      const a = w.nds[i], b = w.nds[i + 1]; if (a === b) continue;
      if (!segs.has(a)) segs.set(a, []); if (!segs.has(b)) segs.set(b, []);
      segs.get(a).push({ other: b, way: w, fw: true }); segs.get(b).push({ other: a, way: w, fw: false });
    }
  }
  const angleAt = (id) => {
    const s = segs.get(id); if (s.length !== 2) return 0;
    const p = xy(id), a = xy(s[0].other), b = xy(s[1].other);
    const u = [p[0] - a[0], p[1] - a[1]], v = [b[0] - p[0], b[1] - p[1]];
    return Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v) || 1))));
  };
  const isJ = (id) => { const s = segs.get(id); if (!s) return false; return s.length >= 3 || (s.length === 2 && s[0].way !== s[1].way && angleAt(id) > 0.6); };
  // chains between junctions / dead ends
  const used = new Set(), chains = [];
  const key = (a, b) => a + '>' + b;
  for (const [start, list] of segs) {
    if (!(isJ(start) || list.length === 1)) continue;
    for (const s0 of list) {
      if (used.has(key(start, s0.other))) continue;
      const ids = [start], steps = [];
      let prev = start, cur = s0;
      for (;;) {
        used.add(key(prev, cur.other)); used.add(key(cur.other, prev));
        ids.push(cur.other); steps.push(cur);
        const n = cur.other, nl = segs.get(n);
        if (isJ(n) || nl.length !== 2) break;
        const nx = nl.find((q) => q.other !== prev) || nl[0];
        if (used.has(key(n, nx.other))) break;
        prev = n; cur = nx;
      }
      chains.push({ ids, steps });
    }
  }
  // closed loops with no junction (rare): skip
  // one-way chains run in the direction of traffic (lane paint and turn arrows are drawn relative to the chain)
  const against = (st) => { const t = st.way.t, h = t.highway; const ow = t.oneway === 'yes' || t.oneway === '1' || t.oneway === '-1' || h === 'motorway' || ((h || '').endsWith('_link') && t.oneway !== 'no'); return ow && (st.fw === (t.oneway === '-1')); };
  for (const c of chains) {
    if (c.steps.filter(against).length * 2 > c.steps.length) { c.ids.reverse(); c.steps = c.steps.reverse().map((st) => ({ ...st, fw: !st.fw })); }
  }
  // per-chain geometry + per-vertex lane profile
  for (const c of chains) {
    c.pts = c.ids.map((id) => [xy(id)[0], xy(id)[1]]);
    c.prof = c.steps.map((st) => laneProfile(st.way.t, st.fw));
    c.prof.push(c.prof[c.prof.length - 1]);
    if (trace) applyTrace(c, trace);
    c.cum = [0]; for (let i = 1; i < c.pts.length; i++) c.cum.push(c.cum[i - 1] + Math.hypot(c.pts[i][0] - c.pts[i - 1][0], c.pts[i][1] - c.pts[i - 1][1]));
    c.len = c.cum[c.cum.length - 1];
    c.a = c.ids[0]; c.b = c.ids[c.ids.length - 1];
    c.major = c.prof.some((p) => p.major);
    c.cut = [0, 0];
    c.minor = c.prof.every((p) => MINOR.has(p.cls));   // driveways, parking aisles: tuck under the street, no junction
  }
  const sigNodes = [], stopNodes = [];
  for (const [id, v] of P) { if (v[2] === 'traffic_signals') sigNodes.push(v); else if (v[2] === 'stop') stopNodes.push(v); }
  // junction clusters: junctions joined by a short chain (median crossings of divided roads) merge;
  // a chain left with (almost) nothing between its two cutbacks merges its junctions on the next pass
  const forced = new Set(); let junctions = [];
  for (let pass = 0; pass < 4; pass++) {
  for (const c of chains) { c.cut = [0, 0]; c.internal = false; c.gaps = []; c.endJ = [null, null]; }
  const parent = new Map(); const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (const id of segs.keys()) if (isJ(id)) parent.set(id, id);
  const divAt = (id) => segs.get(id).some((q) => { const pr = laneProfile(q.way.t, q.fw); return pr.ow && pr.major; });
  const shortLink = (c) => !c.minor && (c.len < 32 || (c.len < 55 && divAt(c.a) && divAt(c.b)));   // median crossovers of divided roads
  for (const c of chains) if (parent.has(c.a) && parent.has(c.b) && (shortLink(c) || forced.has(c)) && c.a !== c.b) parent.set(find(c.a), find(c.b));
  const clusters = new Map();
  for (const id of parent.keys()) { const r = find(id); if (!clusters.has(r)) clusters.set(r, { nodes: [], ends: [] }); clusters.get(r).nodes.push(id); }
  for (const c of chains) {
    const ca = parent.has(c.a) ? find(c.a) : null, cb = parent.has(c.b) ? find(c.b) : null;
    if (ca && ca === cb && (shortLink(c) || forced.has(c))) { c.internal = true; continue; }
    if (ca) clusters.get(ca).ends.push({ c, at: 0 });
    if (cb) clusters.get(cb).ends.push({ c, at: 1 });
  }
  // end frame: attach point, outward direction, left/right half widths (relative to the outward direction)
  const endFrame = (e) => {
    const c = e.c, pts = c.pts;
    const p0 = e.at === 0 ? pts[0] : pts[pts.length - 1];
    // direction from a point ~8 m in (robust to a short first segment)
    const sIn = Math.min(16, c.len * 0.5), q = pointAt(c, e.at === 0 ? sIn : c.len - sIn);   // (16 m: a traced end can bend slightly where it meets the map node)
    let dx = q[0] - p0[0], dz = q[1] - p0[1]; const L = Math.hypot(dx, dz) || 1; dx /= L; dz /= L;
    const pr = e.at === 0 ? c.prof[0] : c.prof[c.prof.length - 1];
    // chain's own frame: right = (-tz, tx) for travel along the chain; outward at the far end runs backwards
    const hR = pr.hw + pr.sh, hL = pr.hw - pr.sh;     // right/left of the chain direction (sh shifts toward left when negative)
    const [ol, or] = e.at === 0 ? [hL, hR] : [hR, hL];   // left/right when looking outward
    return { p0, d: [dx, dz], hl: ol + 0.2, hr: or + 0.2, major: c.major };
  };
  junctions = [];
  for (const [, J] of clusters) {
    if (J.ends.length < 2) continue;
    const cx = J.nodes.reduce((a, id) => a + xy(id)[0], 0) / J.nodes.length, cz = J.nodes.reduce((a, id) => a + xy(id)[1], 0) / J.nodes.length;
    const all = J.ends.map((e) => ({ e, ...endFrame(e) }));
    let F = all.filter((f) => !f.e.c.minor);
    if (F.length < 2) F = all;                                   // a junction of driveways only
    for (const f of all) if (!F.includes(f)) f.e.c.cut[f.e.at] = 0;   // minor roads run in under the street
    // curb cuts: the street's curb and sidewalk open where a driveway or parking aisle comes in
    if (F !== all) for (const m of all) if (!F.includes(m)) for (const f of F) {
      const c = f.e.c, dir = f.e.at === 0 ? f.d : [-f.d[0], -f.d[1]];
      const right = -dir[1] * m.d[0] + dir[0] * m.d[1] > 0;
      c.gaps.push({ s: f.e.at === 0 ? 0 : c.len, side: right ? 1 : -1, w: Math.max(m.hl, m.hr) + 1.8 });
    }
    if (F.length < 2) continue;
    if (F.length === 2 && F[0].d[0] * F[1].d[0] + F[0].d[1] * F[1].d[1] < -0.9) { for (const f of F) f.e.c.cut[f.e.at] = 0; continue; }   // street just continues

    for (const f of F) f.ang = Math.atan2(f.p0[1] + f.d[1] * 12 - cz, f.p0[0] + f.d[0] * 12 - cx);
    F.sort((a, b) => b.ang - a.ang);   // clockwise from above (z points south)
    // corner between consecutive ends: f's left boundary meets g's right boundary
    const n = F.length, cut = F.map(() => 2);
    const corners = [];
    const leftN = (d) => [d[1], -d[0]];   // left of an outward direction (x east, z south): rotate -90
    for (let i = 0; i < n; i++) {
      const f = F[i], g = F[(i + 1) % n];
      const nf = leftN(f.d), ng = leftN(g.d);
      const A = [f.p0[0] + nf[0] * f.hl, f.p0[1] + nf[1] * f.hl];        // a point on f's left edge
      const B = [g.p0[0] - ng[0] * g.hr, g.p0[1] - ng[1] * g.hr];        // a point on g's right edge
      const den = f.d[0] * g.d[1] - f.d[1] * g.d[0];
      let tf = 0, tg = 0, ok = Math.abs(den) > 0.5;   // nearly parallel neighbours (< 30 deg) join straight
      if (ok) { const wx = B[0] - A[0], wz = B[1] - A[1]; tf = (wx * g.d[1] - wz * g.d[0]) / den; tg = (wx * f.d[1] - wz * f.d[0]) / den; ok = tf > -6 && tg > -6 && tf < 25 && tg < 25; }
      const R = f.major || g.major ? 9 : 5;
      if (ok) { tf = Math.max(0, tf); tg = Math.max(0, tg); cut[i] = Math.max(cut[i], Math.min(tf + R, 22)); cut[(i + 1) % n] = Math.max(cut[(i + 1) % n], Math.min(tg + R, 22)); corners.push({ ok, P: [A[0] + f.d[0] * tf, A[1] + f.d[1] * tf] }); }
      else corners.push({ ok: false });
    }
    // polygon: for each end, its right then left corner at the cut, curb returns between
    const ring = [];
    for (let i = 0; i < n; i++) {
      const f = F[i], nf = leftN(f.d), t = Math.min(cut[i], f.e.c.len * 0.49 + (f.e.c.internal ? 0 : 0));
      f.t = t;
      const R0 = [f.p0[0] + f.d[0] * t - nf[0] * f.hr, f.p0[1] + f.d[1] * t - nf[1] * f.hr];
      const L0 = [f.p0[0] + f.d[0] * t + nf[0] * f.hl, f.p0[1] + f.d[1] * t + nf[1] * f.hl];
      f.R0 = R0; f.L0 = L0;
    }
    const cornerLines = [];
    for (let i = 0; i < n; i++) {
      const f = F[i], g = F[(i + 1) % n], k = corners[i];
      ring.push(f.R0, f.L0);
      const cl = [f.L0];
      if (k.ok) for (let u = 1; u < 6; u++) { const s = u / 6, w0 = (1 - s) * (1 - s), w1 = 2 * s * (1 - s), w2 = s * s; const q = [w0 * f.L0[0] + w1 * k.P[0] + w2 * g.R0[0], w0 * f.L0[1] + w1 * k.P[1] + w2 * g.R0[1]]; ring.push(q); cl.push(q); }
      cl.push(g.R0); cornerLines.push({ pts: cl, a: f, b: g });
    }
    for (const f of F) { if (f.e.at === 0) f.e.c.cut[0] = f.t; else f.e.c.cut[1] = f.t; }
    let rmax = 0; for (const p of ring) rmax = Math.max(rmax, Math.hypot(p[0] - cx, p[1] - cz));
    const near = (L) => L.some((v) => Math.hypot(v[0] - cx, v[1] - cz) < rmax + 18);
    const JN = { cx, cz, ring, ends: F, corners: cornerLines, major: F.some((f) => f.major), r: rmax, signal: near(sigNodes) };
    JN.stopEnds = new Set();
    if (!JN.signal) for (const f of F) for (const v of stopNodes) {      // a stop sign belongs to the leg it stands on
      const wx = v[0] - f.p0[0], wz = v[1] - f.p0[1], along = wx * f.d[0] + wz * f.d[1], lat = Math.abs(wx * f.d[1] - wz * f.d[0]);
      if (along > -8 && along < f.t + 25 && lat < Math.max(f.hl, f.hr) + 6) JN.stopEnds.add(f);
    }
    for (const f of F) f.e.c.endJ[f.e.at] = JN;
    junctions.push(JN);
  }
  let more = 0;
  for (const c of chains) if (!c.internal && !c.minor && !forced.has(c) && c.a !== c.b && c.cut[0] > 0 && c.cut[1] > 0 && c.cut[0] + c.cut[1] > c.len - 6 && c.len < 70) { forced.add(c); more++; }
  if (!more) break;
  }

  function stopPoint(x, z, d) {
    let best = null, bd = 45;
    for (const J of junctions) {
      const dj = Math.hypot(J.cx - x, J.cz - z); if (dj > bd + 25) continue;
      for (const f of J.ends) {
        if (f.d[0] * -d[0] + f.d[1] * -d[1] < 0.8) continue;
        const wx = x - f.p0[0], wz = z - f.p0[1], lat = wx * f.d[1] - wz * f.d[0], along = wx * f.d[0] + wz * f.d[1];
        if (Math.abs(lat) > Math.max(f.hl, f.hr) + 4 || along < -30 || along > f.t + 40) continue;
        const score = Math.abs(along - f.t);
        const back = f.t + (J.signal ? 5.4 : 1.4);
        if (score < bd) { bd = score; best = [f.p0[0] + f.d[0] * back + f.d[1] * lat, f.p0[1] + f.d[1] * back - f.d[0] * lat]; }
      }
    }
    return best;
  }
  return { chains, junctions, stopPoint };
}

// Roads traced on sharp aerial imagery: the chain follows the traced centre (every ~4 m between its map nodes)
// and takes the traced pavement width; junction nodes stay where the map has them so legs still meet.
function applyTrace(c, trace) {
  const npts = [c.pts[0]], nsteps = [], nprof = [];
  let lastHw = null, used = 0;
  const withHw = (p, hw) => {
    if (hw == null) return p;
    const q = { ...p, hw: Math.max(1.6, hw), sh: 0 };
    const n = p.nf + p.nb, implied = Math.max(1, Math.round((2 * hw - 1.0) / 3.6));
    const tagged = !!(p.tagLanes);
    if (!tagged && n !== implied) { if (p.ow) q.nf = implied; else { q.nf = Math.max(1, Math.floor(implied / 2)); q.nb = Math.max(1, implied - q.nf); } }
    return q;
  };
  for (let i = 0; i < c.steps.length; i++) {
    const st = c.steps[i], T0 = trace[st.way.id], T = T0 && T0.conf >= 0.3 ? T0 : null, a = c.pts[i], b = c.pts[i + 1];
    const dx = b[0] - a[0], dz = b[1] - a[1], L2 = dx * dx + dz * dz || 1, L = Math.sqrt(L2);
    const mid = [];
    if (T) for (const q of T.st) {
      // every station is used: the tracer already bridges stretches without photo evidence smoothly, and skipping
      // them here made the road hop between the traced centre and the map's centre line (wobble)
      const t = ((q[0] - a[0]) * dx + (q[1] - a[1]) * dz) / L2, lat = Math.abs((q[0] - a[0]) * dz - (q[1] - a[1]) * dx) / L;
      if (t * L > 2 && (1 - t) * L > 2 && lat < 9) mid.push([t, q]);
    }
    mid.sort((p, q) => p[0] - q[0]);
    let lastT = -1;
    for (const [t, q] of mid) {
      if ((t - lastT) * L < 3.5) continue; lastT = t;
      npts.push([q[0], q[1]]); nsteps.push(st); nprof.push(withHw(c.prof[i], q[2])); lastHw = q[2]; used++;
    }
    npts.push(b); nsteps.push(st); nprof.push(withHw(c.prof[i], mid.length ? lastHw : null)); if (!mid.length) nprof[nprof.length - 1]._untraced = true;
  }
  if (!used) return;
  // untraced stretches (short ways at junctions, where the photo is not trusted) borrow the nearest traced width
  const tw = nprof.map((p) => (p._untraced ? null : p.hw));
  for (let i = 0; i < nprof.length; i++) if (tw[i] == null) {
    let k = 1, hw = null; while (hw == null && k < nprof.length) { hw = tw[i - k] ?? tw[i + k] ?? null; k++; }
    if (hw != null) nprof[i] = withHw(nprof[i], Math.max(hw, nprof[i].hw * 0.9));
  }
  // the chain's end nodes move sideways onto the traced centre line (along the road they stay put)
  const side = (iEnd, iNext) => {
    const e = npts[iEnd], q = npts[iNext], r = npts[iNext + (iNext > iEnd ? 1 : -1)] || q;
    let tx = r[0] - q[0], tz = r[1] - q[1]; const L = Math.hypot(tx, tz) || 1; tx /= L; tz /= L;
    const along = (e[0] - q[0]) * tx + (e[1] - q[1]) * tz;
    const nx = q[0] + tx * along, nz = q[1] + tz * along;
    if (Math.hypot(nx - e[0], nz - e[1]) < 5) npts[iEnd] = [nx, nz];
  };
  if (npts.length >= 4) { side(0, 1); side(npts.length - 1, npts.length - 2); }
  nprof.push(nprof[nprof.length - 1]);
  c.pts = npts; c.steps = nsteps; c.prof = nprof; c.traced = used;
}

export function pointAt(c, s) {
  s = Math.max(0, Math.min(c.len, s));
  let i = 0; while (i < c.pts.length - 2 && c.cum[i + 1] < s) i++;
  const f = (s - c.cum[i]) / Math.max(1e-6, c.cum[i + 1] - c.cum[i]);
  return [c.pts[i][0] + (c.pts[i + 1][0] - c.pts[i][0]) * f, c.pts[i][1] + (c.pts[i + 1][1] - c.pts[i][1]) * f];
}
// polyline + lane profile, smoothed: lane counts snap, widths and bay shifts taper over ~25 m
export function profileSampler(c) {
  const N = Math.max(2, Math.ceil(c.len) + 1), HW = new Float32Array(N), SH = new Float32Array(N), seg = new Int32Array(N);
  let i = 0;
  for (let k = 0; k < N; k++) { const s = Math.min(c.len, k); while (i < c.pts.length - 2 && c.cum[i + 1] < s) i++; seg[k] = i; HW[k] = c.prof[i].hw; SH[k] = c.prof[i].sh; }
  const box = (A, W) => { const o = new Float32Array(N); for (let k = 0; k < N; k++) { let a = 0, n = 0; for (let j = -W; j <= W; j++) { const q = Math.max(0, Math.min(N - 1, k + j)); a += A[q]; n++; } o[k] = a / n; } return o; };
  const HWs = box(box(HW, 6), 6), SHs = box(box(SH, 6), 6);
  // gently rounded centreline (keeps the ends where they are)
  return (s, o) => {
    const k = Math.max(0, Math.min(N - 1, Math.round(s))), pr = c.prof[seg[k]];
    const p = pointAt(c, s), q = pointAt(c, Math.min(c.len, s + 1.5)), b = pointAt(c, Math.max(0, s - 1.5));
    let tx = q[0] - b[0], tz = q[1] - b[1]; const L = Math.hypot(tx, tz) || 1; tx /= L; tz /= L;
    o.tx = tx; o.tz = tz; o.rx = -tz; o.rz = tx; o.grade = 0;
    const sh = SHs[k];
    o.x = p[0] + o.rx * sh; o.z = p[1] + o.rz * sh; o.y = 0;
    o.hp = HWs[k]; o.nf = pr.nf; o.nb = pr.nb; o.mark = pr.mark; o.edge = pr.edge;
    o.sol = (c.endJ[0] && c.endJ[0].signal && s < c.cut[0] + 36) || (c.endJ[1] && c.endJ[1].signal && s > c.len - c.cut[1] - 36) ? 1 : 0;
    return o;
  };
}

// ---------- ground ----------
// the lidar bare-earth model already contains the pavement; a light blur removes the 2 m post stair-steps
// Road surface height: the ground smoothed over ~10 m (Gaussian), so pavement runs as a smooth grade the way it is
// built, instead of copying every lump in the elevation data (that made 20-30 cm bumps every few metres).
// Computed per 64 m block on demand, on a 2 m lattice, and interpolated.
const RB = 64, RS = 2, RSIG = 10, RMARG = 32, RBLK = new Map();
function roadBlock(bx, bz) {
  const key = bx * 100003 + bz; let G = RBLK.get(key); if (G) return G;
  const n = (RB + 2 * RMARG) / RS + 1, x0 = bx * RB - RMARG, z0 = bz * RB - RMARG, raw = new Float64Array(n * n);
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) raw[k * n + i] = baseHeight(x0 + i * RS, z0 + k * RS);
  const sg = RSIG / RS, R = Math.ceil(sg * 2.5), w = []; let ws = 0; for (let d = -R; d <= R; d++) { const v = Math.exp(-0.5 * d * d / (sg * sg)); w.push(v); ws += v; }
  const tmp = new Float64Array(n * n), out = new Float64Array(n * n);
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) { let a = 0, t = 0; for (let d = -R; d <= R; d++) { const j = i + d; if (j < 0 || j >= n) continue; a += raw[k * n + j] * w[d + R]; t += w[d + R]; } tmp[k * n + i] = a / t; }
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) { let a = 0, t = 0; for (let d = -R; d <= R; d++) { const j = k + d; if (j < 0 || j >= n) continue; a += tmp[j * n + i] * w[d + R]; t += w[d + R]; } out[k * n + i] = a / t; }
  const m = RB / RS + 1, o = RMARG / RS; G = new Float32Array(m * m);
  for (let k = 0; k < m; k++) for (let i = 0; i < m; i++) G[k * m + i] = out[(k + o) * n + (i + o)];
  RBLK.set(key, G); return G;
}
export function roadY(x, z) {
  const bx = Math.floor(x / RB), bz = Math.floor(z / RB), G = roadBlock(bx, bz), m = RB / RS + 1;
  const fx = (x - bx * RB) / RS, fz = (z - bz * RB) / RS, i = Math.min(m - 2, Math.floor(fx)), k = Math.min(m - 2, Math.floor(fz)), u = fx - i, v = fz - k;
  return (G[k * m + i] * (1 - u) + G[k * m + i + 1] * u) * (1 - v) + (G[(k + 1) * m + i] * (1 - u) + G[(k + 1) * m + i + 1] * u) * v;
}
// the coarse terrain grid would poke through roads on side slopes: pull it under every road and its sidewalks
export function carveTerrain(plan) {
  const cut = (x, z, r) => {
    const i0 = Math.max(0, Math.floor((x - r + HALF) / CELL)), i1 = Math.min(RES - 1, Math.ceil((x + r + HALF) / CELL));
    const k0 = Math.max(0, Math.floor((z - r + HALF) / CELL)), k1 = Math.min(RES - 1, Math.ceil((z + r + HALF) / CELL));
    for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) {
      const gx = i * CELL - HALF, gz = k * CELL - HALF; if (Math.hypot(gx - x, gz - z) > r) continue;
      const q = k * RES + i, y = roadY(gx, gz) - 0.3; if (H[q] > y) H[q] = y;
    }
  };
  for (const c of plan.chains) {
    if (c.internal) continue;
    const side = c.minor ? 2 : 5;
    for (let s = 0; s <= c.len; s += 3) { const p = pointAt(c, s), pr = c.prof[Math.min(c.prof.length - 1, segOf(c, s))]; cut(p[0], p[1], pr.hw + side); }
  }
  for (const J of plan.junctions) { let r = 0; for (const p of J.ring) r = Math.max(r, Math.hypot(p[0] - J.cx, p[1] - J.cz)); cut(J.cx, J.cz, r + 3); }
}
// medians and islands: ground enclosed by pavement is raised to curb height (poured curbs with soil filled in behind),
// not left at the graded level beside the road, which looked like a ditch
// ground with pavement close on both sides in several directions: a median or traffic island
export function medianAt(inArea, x, z) {
  const dirs = [[1, 0], [0, 1], [0.7071, 0.7071], [0.7071, -0.7071]];
  const hit = (dx, dz) => { for (let d = 1; d <= 16; d += 0.75) if (inArea(x + dx * d, z + dz * d)) return true; return false; };
  let n = 0; for (const [dx, dz] of dirs) if (hit(dx, dz) && hit(-dx, -dz)) n++;
  return n >= 3;
}
export function raiseMedians(inArea) {
  const dirs = [[1, 0], [0, 1], [0.7071, 0.7071], [0.7071, -0.7071]];
  const hit = (x, z, dx, dz) => { for (let d = 1; d <= 16; d += 0.75) if (inArea(x + dx * d, z + dz * d)) return true; return false; };
  let raised = 0;
  for (let k = 0; k < RES; k++) for (let i = 0; i < RES; i++) {
    const x = i * CELL - HALF, z = k * CELL - HALF;
    if (inArea(x, z)) continue;
    if (!(inArea(x + 8, z) || inArea(x - 8, z) || inArea(x, z + 8) || inArea(x, z - 8) || inArea(x + 3, z) || inArea(x - 3, z) || inArea(x, z + 3) || inArea(x, z - 3))) continue;
    let n = 0; for (const [dx, dz] of dirs) if (hit(x, z, dx, dz) && hit(x, z, -dx, -dz)) n++;
    if (n >= 3) { const q = k * RES + i; H[q] = roadY(x, z) + 0.08; raised++; }
    else if (n === 2) { const q = k * RES + i, y = roadY(x, z) + 0.08; if (H[q] > y) { H[q] = y; raised++; } }   // median noses: pavement on three sides only   // tucked just under the median top (which sits at curb height), so the terrain never pokes through it
  }
  return raised;
}
function segOf(c, s) { let i = 0; while (i < c.pts.length - 2 && c.cum[i + 1] < s) i++; return i; }

// ---------- cross-section templates (offset from the pavement edge, height above it, piece) ----------
// C curb, W sidewalk, G ground (terrain material), S gravel shoulder; 'T' = meet the terrain
const XS = {
  walk: (P, W) => [[0, 0], [0.02, 0.15, 'C'], [0.2, 0.15, 'C'], [0.2 + P, 0.17, 'G'], [0.2 + P + W, 0.19, 'W'], [0.8 + P + W, 0.17, 'G'], [3.8 + P + W, 'T', 'G']],
  curb: () => [[0, 0], [0.02, 0.15, 'C'], [0.2, 0.15, 'C'], [1.6, 0.16, 'G'], [4.6, 'T', 'G']],
  median: () => [[0, 0], [0.02, 0.15, 'C'], [0.2, 0.15, 'C'], [4.2, 0.15, 'M']],   // grass level with the curb top
  rural: () => [[0, 0], [0.9, -0.03, 'S'], [4.0, 'T', 'G']],
  minor: () => [[0, 0], [0.3, -0.02, 'S'], [2.3, 'T', 'G']],
  bare: () => [[0, 0], [0.02, 0.15, 'C'], [0.25, 0.15, 'C'], [0.6, 'T', 'G']],
  // median or island h m across to its middle: curb, then grass filled level with the curb top all the way across
  island: (h) => [[0, 0], [0.02, 0.15, 'C'], [0.25, 0.15, 'C'], [0.3, 0.15, 'M'], [Math.max(0.35, h + 0.8), 0.15, 'M']],     // past the middle: the two sides overlap, no seam
};
const CURBED = new Set(['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street', 'primary_link', 'secondary_link', 'tertiary_link']);
function sidesOf(c, urban) {
  const pr = c.prof[0], t = c.steps[0].way.t, h = pr.cls;
  if (c.minor) return [XS.minor(), XS.minor()];
  if (!urban || !CURBED.has(h)) return [XS.rural(), XS.rural()];
  const res = h === 'residential' || h === 'living_street' || h === 'unclassified';
  const walk = XS.walk(res ? 1.2 : 2.0, res ? 1.5 : 1.8);
  const sw = t.sidewalk, none = sw === 'no' || sw === 'none' || sw === 'separate';
  const R = none || sw === 'left' ? XS.curb() : walk, L = none || sw === 'right' ? XS.curb() : walk;
  if (pr.ow && pr.major) return [XS.median(), R];        // [left, right] of the direction of travel
  return [L, R];
}

export function buildNetwork(plan, T, groundMat, opts = {}) {
  const { chains, junctions } = plan, urban = !!opts.urban;
  const mat = roadMaterial(T);
  const ground = roadY;
  const LIFT = 0.07;
  const tiles = new Map();
  const tile = (x, z) => { const k = Math.floor(x / 400) + ',' + Math.floor(z / 400); if (!tiles.has(k)) tiles.set(k, { road: [], C: mk(), W: mk(), G: mk(), M: mk() }); return tiles.get(k); };
  function mk() { return { p: [], uv: [], rd: [] }; }
  const AREA = opts.area || null;
  if (AREA) { for (const [k, list] of pavementGeometry(AREA, LIFT)) { const [a, b] = k.split(',').map(Number); tile(a * 400 + 1, b * 400 + 1).road.push(...list); } }
  else {
  // ribbons
  for (const c of chains) {
    if (c.internal) continue;
    const s0 = c.cut[0], s1 = c.len - c.cut[1]; if (s1 - s0 < 0.5) continue;
    const samp = profileSampler(c);
    const m = buildRoadMesh(T, { sample: (s, o) => samp(s0 + s, o), len: s1 - s0, shoulder: false, step: 1.5, lift: c.minor ? 0.04 : LIFT, material: mat, ground });
    const mid = pointAt(c, (s0 + s1) / 2); tile(mid[0], mid[1]).road.push(m.geometry);
  }
  // junction surfaces: fan from the centre, 3 rings so the paved area follows the ground
  for (const J of junctions) {
    const pos = [], aR = [], aL = [], aH = [], idx = [];
    const v = (x, z) => { pos.push(x, ground(x, z) + LIFT + 0.005, z); aR.push(0, 0); aL.push(1, 1, 3, 0); aH.push(30); return pos.length / 3 - 1; };
    const RINGS = 3, n = J.ring.length, rows = [];
    const ctr = v(J.cx, J.cz);
    for (let r = 1; r <= RINGS; r++) rows.push(J.ring.map((p) => v(J.cx + (p[0] - J.cx) * r / RINGS, J.cz + (p[1] - J.cz) * r / RINGS)));
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      idx.push(ctr, rows[0][j], rows[0][i]);
      for (let r = 1; r < RINGS; r++) { const a = rows[r - 1][i], b = rows[r - 1][j], c2 = rows[r][i], d = rows[r][j]; idx.push(a, b, c2, b, d, c2); }
    }
    for (let k = 0; k < idx.length; k += 3) {   // make every triangle face up
      const A = idx[k] * 3, B = idx[k + 1] * 3, C = idx[k + 2] * 3;
      const ny = (pos[C] - pos[A]) * (pos[B + 2] - pos[A + 2]) - (pos[C + 2] - pos[A + 2]) * (pos[B] - pos[A]);
      if (ny < 0) { const t = idx[k + 1]; idx[k + 1] = idx[k + 2]; idx[k + 2] = t; }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aRoad', new THREE.Float32BufferAttribute(aR, 2)); g.setAttribute('aLn', new THREE.Float32BufferAttribute(aL, 4)); g.setAttribute('aHP', new THREE.Float32BufferAttribute(aH, 1));
    g.setIndex(idx);
    const nor = new Float32Array(pos.length); for (let i = 1; i < nor.length; i += 3) nor[i] = 1; g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    tile(J.cx, J.cz).road.push(g);
  }

  }
  // ---- where pavement is: a roadside piece never covers another road ----
  const PG = new Map(), pk = (x, z) => Math.floor(x / 16) + ',' + Math.floor(z / 16);
  for (const c of chains) {
    if (c.internal) continue;
    const s0 = c.cut[0], s1 = c.len - c.cut[1]; if (s1 - s0 < 0.5) continue;
    const samp = profileSampler(c), o = {};
    for (let q = s0; q <= s1 + 0.01; q += 1.5) { samp(Math.min(q, s1), o); const k = pk(o.x, o.z); if (!PG.has(k)) PG.set(k, []); PG.get(k).push([o.x, o.z, o.hp, c]); }
  }
  const inRing = (J, x, z) => { const R = J.ring; let ins = false; for (let i = 0, j = R.length - 1; i < R.length; j = i++) { const a = R[i], b = R[j]; if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) ins = !ins; } return ins; };
  const inArea = AREA ? areaTester(AREA.paths) : null;
  const paved = (x, z, own, ownJ) => {
    if (inArea) return inArea(x, z);
    const gx = Math.floor(x / 16), gz = Math.floor(z / 16);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      const L = PG.get((gx + dx) + ',' + (gz + dz)); if (!L) continue;
      for (const q of L) if (q[3] !== own && (q[0] - x) ** 2 + (q[1] - z) ** 2 < (q[2] + 0.1) ** 2) return true;
    }
    for (const J of junctions) if (J !== ownJ && (J.cx - x) ** 2 + (J.cz - z) ** 2 < (J.r + 1) ** 2 && inRing(J, x, z)) return true;
    return false;
  };
  // ---- roadside: sweep a cross-section along an edge line ----
  // rows: [{x, z, nx, nz, y0, u}] edge points with outward normals; xs: template
  const sweep = (rows, xs) => {
    if (rows.length < 2) return;
    const pts = rows.map((r) => {
      const row = []; let stop = false;
      for (const q of xs) {
        const x = r.x + r.nx * q[0], z = r.z + r.nz * q[0];
        if (!stop && row.length && q[0] > 1.0 && paved(x, z, r.own, r.ownJ)) stop = true;   // (the curb itself sits on the edge: the mask is 0.5 m coarse)   // ran into another road: fold the rest away
        if (stop) { row.push(row[row.length - 1]); continue; }
        const y = q[1] === 'T' ? Math.min(heightAt(x, z), r.y0 + 0.1) : q[2] === 'M' ? roadY(x, z) + 0.15 : r.y0 + q[1];   // median top follows the road grade across, so the two sides meet without a step
        row.push([x, y, z, r.u, q[0]]);
      }
      return row;
    });
    for (let i = 0; i < rows.length - 1; i++) {
      const A = pts[i], B = pts[i + 1], T0 = tile(A[0][0], A[0][2]);
      for (let k = 0; k < xs.length - 1; k++) {
        const kind = xs[k + 1][2], buf = T0[kind === 'S' ? 'G' : kind];
        const a = A[k], b = A[k + 1], c2 = B[k], d = B[k + 1];
        if (a === b && c2 === d) continue;
        // outward normal is +offset; order so faces point up / outward
        // face up, or (curb face) toward the road
        const e1 = [c2[0] - a[0], c2[1] - a[1], c2[2] - a[2]], e2 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const nx = e1[1] * e2[2] - e1[2] * e2[1], ny = e1[2] * e2[0] - e1[0] * e2[2], nz = e1[0] * e2[1] - e1[1] * e2[0], nl = Math.hypot(nx, ny, nz) || 1;
        const r = rows[i], flip = ny / nl < -0.2 || (Math.abs(ny / nl) <= 0.2 && nx * r.nx + nz * r.nz > 0);
        const tri = flip ? [a, b, c2, b, d, c2] : [a, c2, b, b, c2, d];
        for (const q of tri) { buf.p.push(q[0], q[1], q[2]); buf.uv.push(q[3] / 3, q[4] / 3); buf.rd.push(kind === 'S' ? 1.5 : 14); }
      }
    }
  };
  if (AREA) {
    // the area's own outline: curbs, sidewalks or shoulders by the nearest road; medians on holes
    const CS = new Map();
    for (const c of chains) {
      if (c.internal || !(plan.keep && plan.keep.has(c))) continue;
      const samp = profileSampler(c), o = {};
      for (let q = 0; q <= c.len; q += 2) { samp(Math.min(q, c.len), o); const k = Math.floor(o.x / 20) + ',' + Math.floor(o.z / 20); if (!CS.has(k)) CS.set(k, []); CS.get(k).push([o.x, o.z, o.tx, o.tz, o.hp, c]); }
    }
    const nearest = (x, z) => { let best = null, bd = 1e9; const gx = Math.floor(x / 20), gz = Math.floor(z / 20); for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const q of CS.get((gx + a) + ',' + (gz + b)) || []) { const d = Math.hypot(q[0] - x, q[1] - z) - q[4]; if (d < bd) { bd = d; best = q; } } return best; };
    for (const ring of boundaryRows(AREA, inArea)) {
      let run = [], cur = null;
      const flush = () => { if (cur) sweep(run, cur); run = []; };
      for (const r of [...ring.rows, ring.rows[0]]) {
        const q = nearest(r.x, r.z);
        let xs;
        const inPave = (plan.pave || []).some((a) => a.covers(r.x, r.z));
        // pavement again within 16 m straight across: this edge belongs to a median or island
        let across = 0; for (let d = 1.5; d <= 16; d += 0.5) if (inArea(r.x + r.nx * d, r.z + r.nz * d)) { across = d; break; }
        if (!across) {   // the rounded end of a median: straight across runs down its length, but pavement lies close on both sides
          // (a street corner also has pavement on both sides: there the roads are not the two halves of one divided road)
          const hitAt = (c, sn) => { const dx = r.nx * c - r.nz * sn, dz = r.nz * c + r.nx * sn; for (let d = 1.5; d <= 16; d += 0.5) if (inArea(r.x + dx * d, r.z + dz * d)) { const q2 = nearest(r.x + dx * d, r.z + dz * d); return q2 && q2[5].prof[0].ow ? q2 : null; } return null; };
          const ca = hitAt(0.5, 0.866), cb = hitAt(0.5, -0.866);
          if (ca && cb && ca[5] !== cb[5] && ca[2] * cb[2] + ca[3] * cb[3] < -0.8) across = 14;   // the two halves of one divided road run opposite ways (a street corner's do not)
        }
        if (across) xs = XS.island(Math.round(across / 2 * 4) / 4);
        else if (inPave) xs = XS.bare();      // photo-traced: just the curb, no sidewalk band
        else if (!q || q[5].minor) xs = XS.minor();
        else if (ring.hole) xs = XS.median();
        else { const sd = sidesOf(q[5], urban), right = (r.x - q[0]) * -q[3] + (r.z - q[1]) * q[2] > 0; xs = sd[right ? 1 : 0]; }
        const key = xs.map((v) => v.join()).join('|');
        if (cur && key !== cur.key) { run.push({ ...r, y0: ground(r.x, r.z) + LIFT, u: 0 }); flush(); }
        if (!cur || key !== cur.key) { cur = xs; cur.key = key; }
        run.push({ x: r.x, z: r.z, nx: r.nx, nz: r.nz, y0: ground(r.x, r.z) + LIFT, u: run.length ? run[run.length - 1].u + Math.hypot(r.x - run[run.length - 1].x, r.z - run[run.length - 1].z) : 0, own: null, ownJ: null });
      }
      flush();
    }
  } else {
  // chain sides, broken at curb cuts
  for (const c of chains) {
    if (c.internal) continue;
    const s0 = c.cut[0], s1 = c.len - c.cut[1]; if (s1 - s0 < 1) continue;
    const samp = profileSampler(c), sides = sidesOf(c, urban), o = {};
    for (const side of [-1, 1]) {
      const xs = sides[side < 0 ? 0 : 1];
      let run = [];
      const flush = () => { sweep(run, xs); run = []; };
      const N = Math.max(1, Math.ceil((s1 - s0) / 2));
      for (let k = 0; k <= N; k++) {
        const s = s0 + (s1 - s0) * k / N;
        if (c.gaps.some((g) => g.side === side && Math.abs(s - g.s) < g.w)) { flush(); continue; }
        samp(s, o);
        const ex = o.x + o.rx * o.hp * side, ez = o.z + o.rz * o.hp * side;
        run.push({ x: ex, z: ez, nx: o.rx * side, nz: o.rz * side, y0: ground(ex, ez) + (c.minor ? 0.04 : LIFT), u: s, own: c, ownJ: null });
      }
      flush();
    }
  }
  // junction corners: curb returns wrap the sidewalk around
  for (const J of junctions) for (const k of J.corners) {
    const ca = k.a.e.c, cb = k.b.e.c;
    const sa = sidesOf(ca, urban), sb = sidesOf(cb, urban);
    // the corner continues f's left side and g's right side (looking outward)
    const xa = k.a.e.at === 0 ? sa[0] : sa[1], xb = k.b.e.at === 0 ? sb[1] : sb[0];
    const nose = k.a.d[0] * k.b.d[0] + k.a.d[1] * k.b.d[1] > 0.9;   // between the two halves of a divided road
    const xs = nose ? XS.median() : xa.length >= xb.length ? xa : xb;
    const P = k.pts, rows = [];
    let u = 0;
    for (let i = 0; i < P.length; i++) {
      const a = P[Math.max(0, i - 1)], b = P[Math.min(P.length - 1, i + 1)];
      let tx = b[0] - a[0], tz = b[1] - a[1]; const L = Math.hypot(tx, tz) || 1; tx /= L; tz /= L;
      let nx = tz, nz = -tx;
      if ((P[i][0] - J.cx) * nx + (P[i][1] - J.cz) * nz < 0) { nx = -nx; nz = -nz; }
      if (i) u += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
      rows.push({ x: P[i][0], z: P[i][1], nx, nz, y0: ground(P[i][0], P[i][1]) + LIFT + 0.005, u, own: null, ownJ: J });
    }
    sweep(rows, xs);
  }

  }
  // ---- materials ----
  const conc = (joints) => {
    const m = new THREE.MeshStandardMaterial({ map: T.asphalt.alb, roughness: 0.92 });
    m.color.setRGB(joints ? 2.5 : 2.2, joints ? 2.42 : 2.15, joints ? 2.25 : 2.02);
    if (joints) m.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
        float jl = 0.5 - abs(fract(vMapUv.x * 2.0) - 0.5);
        diffuseColor.rgb *= mix(0.55, 1.0, smoothstep(0.004, 0.014, jl));`);
    };
    return m;
  };
  const curbMat = conc(false), walkMat = conc(true);
  const group = new THREE.Group();
  const TURF = (x, z) => { const n = Math.sin(x * 0.37 + z * 0.21) * 0.5 + Math.sin(x * 0.11 - z * 0.29) * 0.5; return [0.30 + 0.03 * n, 0.36 + 0.04 * n, 0.17 + 0.02 * n]; };   // mowed median grass
  const toGeo = (b, ground, colorFn) => {
    if (!b.p.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(b.p, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
    if (ground) { const n = b.p.length / 3, col = new Float32Array(n * 3); for (let i = 0; i < n; i++) { const c = colorFn ? colorFn(b.p[i * 3], b.p[i * 3 + 2]) : groundColor(b.p[i * 3], b.p[i * 3 + 2], b.p[i * 3 + 1], 0.02, 999, 0); col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; } g.setAttribute('color', new THREE.BufferAttribute(col, 3)); }
    if (ground) { const n = b.p.length / 3; g.setAttribute('aRock', new THREE.BufferAttribute(new Float32Array(n), 1)); g.setAttribute('aCanopy', new THREE.BufferAttribute(new Float32Array(n), 1)); g.setAttribute('aRoadD', new THREE.Float32BufferAttribute(b.rd, 1)); }
    g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
  };
  for (const [, t] of tiles) {
    const g = t.road.length ? mergeGeometries(t.road, false) : null;
    if (g) { g.computeBoundingSphere(); const mesh = new THREE.Mesh(g, mat); mesh.receiveShadow = true; mesh.renderOrder = -3; group.add(mesh); }
    for (const [key, m] of [['C', curbMat], ['W', walkMat], ['G', groundMat], ['M', groundMat]]) {
      const geo = toGeo(t[key], key === 'G' || key === 'M', key === 'M' ? TURF : null); if (!geo || !m) continue;
      const mesh = new THREE.Mesh(geo, m); mesh.receiveShadow = true; mesh.castShadow = key === 'C'; group.add(mesh);
    }
  }
  // medians and islands: one flat top of soil level with the curb, filling the whole hole (the 5 m terrain grid
  // cannot hold a 10 m median up, and strips swept in from each curb left a seam and a dip at the noses)
  if (AREA && groundMat) {
    const b = { p: [], uv: [], rd: [] };
    for (const e of AREA.ex) for (const h of e.holes) {
      const a = Math.abs(ClipperLib.Clipper.Area(h)) / 1e4; if (a < 4 || a > 40000) continue;
      // only medians and islands (nowhere wider than ~16 m), not whole blocks ringed by streets
      { const co = new ClipperLib.ClipperOffset(2, 20), o = new ClipperLib.Paths(); co.AddPath(h, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon); co.Execute(o, -800); if (o.length) continue; }
      const ring = h.map((q) => new THREE.Vector2(q.X / 100, q.Y / 100));
      const tri = THREE.ShapeUtils.triangulateShape(ring, []);
      // subdivide each triangle so the top follows the road grade
      const put = (x, z) => { b.p.push(x, roadY(x, z) + 0.145, z); b.uv.push(x / 4, z / 4); b.rd.push(999); };
      const sub = (A, B, C, d) => {
        const L = Math.max(Math.hypot(A.x - B.x, A.y - B.y), Math.hypot(B.x - C.x, B.y - C.y), Math.hypot(C.x - A.x, C.y - A.y));
        if (L < 6 || d > 5) { put(A.x, A.y); put(B.x, B.y); put(C.x, C.y); return; }
        const ab = A.clone().add(B).multiplyScalar(0.5), bc = B.clone().add(C).multiplyScalar(0.5), ca = C.clone().add(A).multiplyScalar(0.5);
        sub(A, ab, ca, d + 1); sub(ab, B, bc, d + 1); sub(ca, bc, C, d + 1); sub(ab, bc, ca, d + 1);
      };
      for (const [i, j, k] of tri) sub(ring[i], ring[j], ring[k], 0);
    }
    if (b.p.length) {
      // face up
      for (let i = 0; i < b.p.length; i += 9) { const ny = (b.p[i + 6] - b.p[i]) * (b.p[i + 5] - b.p[i + 2]) - (b.p[i + 8] - b.p[i + 2]) * (b.p[i + 3] - b.p[i]); if (ny < 0) for (let k = 0; k < 3; k++) { const t = b.p[i + 3 + k]; b.p[i + 3 + k] = b.p[i + 6 + k]; b.p[i + 6 + k] = t; } }
      const geo = toGeo(b, true, TURF); const mesh = new THREE.Mesh(geo, groundMat); mesh.receiveShadow = true; group.add(mesh);
    }
  }
  return group;
}

// The route was baked with its own simple lane guess; once the street network exists, put the car in a real lane
// of the ribbon it is driving on (left-most through lane on one-ways, the lane next to the centre line otherwise).
// Where lane paint was read off the photo: put the car in the centre of a real lane (between the curbs and the
// painted lines), keeping the lane it was already in, and never in a turn bay (a lane fenced by a solid line).
export function refineLanesFromPaint(plan, road, inArea) {
  const areas = (plan.pave || []).filter((a) => a.paint && a.paint.length); if (!areas.length || !road.LO) return 0;
  const seg = [];
  for (const a of areas) for (const l of a.paint) for (let i = 0; i < l.pts.length - 1; i++) seg.push([l.pts[i], l.pts[i + 1], l.kind]);
  const cross = (ax, az, bx, bz) => {   // paint lines crossed between two points: returns [t, kind]
    const out = [];
    for (const [p, q, kind] of seg) {
      const d1x = bx - ax, d1z = bz - az, d2x = q[0] - p[0], d2z = q[1] - p[1], den = d1x * d2z - d1z * d2x; if (Math.abs(den) < 1e-9) continue;
      const t = ((p[0] - ax) * d2z - (p[1] - az) * d2x) / den, u = ((p[0] - ax) * d1z - (p[1] - az) * d1x) / den;
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1) out.push([t, kind]);
    }
    return out;
  };
  const M = road.M, LO = Float32Array.from(road.LO), HAVE = new Uint8Array(M); let n = 0;
  // the lane builder's own lane centres (through lanes only), where it made them
  const cseg = []; for (const a of areas) for (const l of a.lanes || []) for (let i = 0; i < l.pts.length - 1; i++) cseg.push([l.pts[i], l.pts[i + 1]]);
  const crossC = (ax, az, bx, bz, tx, tz) => { const out = []; for (const [p, q] of cseg) {
    if ((q[0] - p[0]) * tx + (q[1] - p[1]) * tz <= 0) continue;   // only lanes going our way
    const d1x = bx - ax, d1z = bz - az, d2x = q[0] - p[0], d2z = q[1] - p[1], den = d1x * d2z - d1z * d2x; if (Math.abs(den) < 1e-9) continue;
    const t = ((p[0] - ax) * d2z - (p[1] - az) * d2x) / den, u = ((p[0] - ax) * d1z - (p[1] - az) * d1x) / den;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && Math.abs((d1x * d2x + d1z * d2z) / (Math.hypot(d1x, d1z) * Math.hypot(d2x, d2z))) < 0.5) out.push(t); } return out; };
  for (let m = 0; m < M; m++) {
    const x = road.P[m * 2], z = road.P[m * 2 + 1], tx = road.T[m * 2], tz = road.T[m * 2 + 1], rx = -tz, rz = tx;
    if (!areas.some((a) => a.covers(x, z))) continue;
    const o = road.LO[m];
    if (cseg.length) {
      // lane centres within 6 m of where we are, on our side: drive the right-most (left-most before a left turn)
      const cs = crossC(x + rx * (o - 6), z + rz * (o - 6), x + rx * (o + 6), z + rz * (o + 6), tx, tz).map((t) => o - 6 + 12 * t);
      if (cs.length) { const left = road.TURN && road.TURN[m] < 0; LO[m] = left ? Math.min(...cs) : Math.max(...cs); HAVE[m] = 1; n++; continue; }
    }
    // the pavement run under the car, across the road
    let lo = o, hi = o;
    if (!inArea(x + rx * o, z + rz * o)) continue;
    while (lo > o - 20 && inArea(x + rx * (lo - 0.2), z + rz * (lo - 0.2))) lo -= 0.2;
    while (hi < o + 20 && inArea(x + rx * (hi + 0.2), z + rz * (hi + 0.2))) hi += 0.2;
    if (hi - lo > 19) continue;                     // open junction area: leave as is
    const cs = cross(x + rx * lo, z + rz * lo, x + rx * hi, z + rz * hi).map(([t, k]) => [lo + (hi - lo) * t, k]).sort((a, b) => a[0] - b[0]);
    if (!cs.length) continue;
    const bounds = [[lo, 'edge'], ...cs, [hi, 'edge']], lanes = [];
    for (let i = 0; i < bounds.length - 1; i++) {
      const a = bounds[i], b = bounds[i + 1]; if (b[0] - a[0] < 2.2) continue;
      const bay = (a[1] === 'solid' && b[1] === 'edge') || (a[1] === 'edge' && b[1] === 'solid') || (a[1] === 'solid' && b[1] === 'solid' && bounds.length <= 4);   // a turn lane: between its solid line and the curb
      lanes.push({ c: (a[0] + b[0]) / 2 + (a[1] === 'edge' ? 0.15 : 0) - (b[1] === 'edge' ? 0.15 : 0), bay });
    }
    const ok = lanes.filter((l) => !l.bay); if (!ok.length) continue;
    // keep right: the right-most lane that is not a turn lane (route right = +), or the left-most before a left turn
    let best = ok[0]; for (const l of ok) if (road.TURN && road.TURN[m] < 0 ? l.c < best.c : l.c > best.c) best = l;
    LO[m] = best.c; n++;
  }
  // short gaps between lane-centre readings (crossings, the edge of a turn lane): carry the lane across in a straight
  // blend instead of falling back to the map guess, so the car does not drift towards the curb near junctions
  if (cseg.length) {
    let last = -1;
    for (let m = 0; m < M; m++) {
      if (!HAVE[m]) continue;
      if (last >= 0 && m - last > 1 && m - last <= 25) for (let q = last + 1; q < m; q++) LO[q] = LO[last] + (LO[m] - LO[last]) * (q - last) / (m - last);
      last = m;
    }
  }
  const ease = (A, W) => { const out = new Float32Array(M); for (let m = 0; m < M; m++) { let a = 0, k = 0; for (let j = -W; j <= W; j++) { a += A[Math.max(0, Math.min(M - 1, m + j))]; k++; } out[m] = a / k; } return out; };
  road.LO = ease(ease(LO, 4), 4);
  return n;
}
export function alignRouteLanes(plan, road) {
  const G = new Map(), key = (x, z) => Math.floor(x / 10) + ',' + Math.floor(z / 10);
  for (const c of plan.chains) {
    if (c.internal || c.minor) continue;
    const samp = profileSampler(c);
    for (let s = 0; s <= c.len; s += 1.5) { const o = samp(s, {}); o.c = c; o.s = s; const k = key(o.x, o.z); if (!G.has(k)) G.set(k, []); G.get(k).push(o); }
  }
  const M = road.M, LO = new Float32Array(M), have = new Uint8Array(M), SAMP = new Map();
  // turns along the route: a left turn within the next 150 m means: be in the left lane for it
  const TURN = new Int8Array(M), hd = (m) => Math.atan2(road.T[m * 2 + 1], road.T[m * 2]);
  for (let m = 0; m < M; m++) {
    const a = Math.max(0, m - 10), b = Math.min(M - 1, m + 10); let dh = hd(b) - hd(a); dh = Math.atan2(Math.sin(dh), Math.cos(dh));
    if (Math.abs(dh) > 0.8 && Math.abs(hd(Math.min(M - 1, m + 1)) - hd(Math.max(0, m - 1))) > 0.05) {   // a junction turn (not a long bend)
      const sg = dh > 0 ? 1 : -1;                         // z points south: positive = clockwise = right turn
      for (let q = Math.max(0, m - 75); q < m; q++) if (!TURN[q]) TURN[q] = sg;
    }
  }
  road.TURN = TURN;
  let cur = null;     // the carriageway we are on: keep it while it is still under us (no hopping to a nearby road)
  for (let m = 0; m < M; m++) {
    const x = road.P[m * 2], z = road.P[m * 2 + 1], tx = road.T[m * 2], tz = road.T[m * 2 + 1];
    let best = null, bd = 6, bc = null, bcd = 6;
    const gx = Math.floor(x / 10), gz = Math.floor(z / 10);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) for (const o of G.get((gx + dx) + ',' + (gz + dz)) || []) {
      if (Math.abs(o.tx * tx + o.tz * tz) < 0.85) continue;
      const d = Math.hypot(o.x - x, o.z - z); if (d < bd) { bd = d; best = o; }
      if (o.c === cur && d < bcd) { bcd = d; bc = o; }
    }
    if (bc && bcd < bd + 2.5) best = bc;
    if (!best) continue;
    cur = best.c;
    // project exactly onto the chain (the samples are 1.5 m apart) so the lane line is smooth, not stepped
    let sp = SAMP.get(best.c); if (!sp) { sp = profileSampler(best.c); SAMP.set(best.c, sp); }
    const sx = Math.max(0, Math.min(best.c.len, best.s + (x - best.x) * best.tx + (z - best.z) * best.tz));
    const o = sp(sx, {}); o.c = best.c; o.s = sx;
    const same = o.tx * tx + o.tz * tz > 0, pr = o.c.prof[Math.min(o.c.prof.length - 1, segOf(o.c, o.s))];
    const n = o.nf + o.nb, lw = (o.hp - 0.1) * 2 / Math.max(1, n);
    let xl;   // our lane centre, in the chain's frame (right of the chain direction = +)
    // like a driver: keep to the right-most through lane, and move to the left-most one before a left turn
    const wantLeft = TURN[m] < 0;
    if (o.nb === 0) {
      const turns = pr.tf || [], thru = [];
      for (let k = 0; k < Math.max(o.nf, turns.length); k++) { const v = turns[k]; if (!v || v === 'none' || /through/.test(v)) thru.push(k); }
      if (!thru.length) thru.push(0);
      const k = wantLeft ? thru[0] : thru[thru.length - 1];
      xl = o.nf === 1 ? 0 : -o.hp + 0.1 + lw * (k + 0.5);
      if (!same) xl = 0;   // driving against a one-way chain should not happen: stay central
    } else {
      const c0 = (o.nb - o.nf) * 0.5 * lw, mine = same ? o.nf : o.nb;
      const k = wantLeft ? 0 : Math.max(0, mine - 1);           // 0 = next to the centre line
      xl = same ? c0 + lw * (k + 0.5) : c0 - lw * (k + 0.5);
    }
    const wx = o.x + o.rx * xl, wz = o.z + o.rz * xl;
    LO[m] = (wx - x) * -tz + (wz - z) * tx;   // route right = (-tz, tx)
    have[m] = 1;
  }
  // fill gaps (inside junctions) by carrying values across, then smooth so lane changes are gentle
  let last = -1;
  for (let m = 0; m < M; m++) if (have[m]) { if (last >= 0) for (let q = last + 1; q < m; q++) LO[q] = LO[last] + (LO[m] - LO[last]) * (q - last) / (m - last); else for (let q = 0; q < m; q++) LO[q] = LO[m]; last = m; }
  if (last >= 0) for (let q = last + 1; q < M; q++) LO[q] = LO[last]; else return;
  const ease = (A, W) => { const out = new Float32Array(M); for (let m = 0; m < M; m++) { let a = 0, k = 0; for (let j = -W; j <= W; j++) { a += A[Math.max(0, Math.min(M - 1, m + j))]; k++; } out[m] = a / k; } return out; };
  road.LO = ease(ease(LO, 6), 6);
}

// Drive like a person: pick a lane and stay in it. The lane guesses above are made sample by sample, so a missing dash
// or a widening can flip them back and forth. Here a lane change only happens when the new lane holds for 30 m ahead,
// and it is done the way a driver does it: one smooth move over ~55 m (about 4 s at town speeds), finished before the
// point where the new lane is needed. Small drifts of the lane centre (tapers, curb wiggles) are followed gently.
export function settleLanes(road, DS) {
  // last pass on the driven line: drop single-sample spikes (a median over 18 m), then smooth over ~30 m so every
  // change of lane is one gentle move
  const M = road.M, A = road.LO, med = new Float32Array(M), W = Math.round(9 / DS);
  for (let m = 0; m < M; m++) { const w = []; for (let j = -W; j <= W; j++) w.push(A[Math.max(0, Math.min(M - 1, m + j))]); w.sort((p, q) => p - q); med[m] = w[W]; }
  const box = (B, R) => { const o = new Float32Array(M); for (let m = 0; m < M; m++) { let a = 0; for (let j = -R; j <= R; j++) a += B[Math.max(0, Math.min(M - 1, m + j))]; o[m] = a / (2 * R + 1); } return o; };
  const out = box(box(med, Math.round(8 / DS)), Math.round(8 / DS));
  let n = 0; for (let m = 1; m < M; m++) if (Math.abs(out[m] - A[m]) > 1.5) n++;
  road.LO = out; return n;
}
