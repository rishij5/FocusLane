// Procedural road builder: a design spec (design.json) in, the game's pave format out.
// Shape comes from the spec's centrelines (OSM, smoothed); everything else is built from numbers and rules:
//   carriageway = centreline +- lanes x lane width (+ turn bays that widen it over a taper),
//   corners     = a fillet of the junction's corner radius between neighbouring legs,
//   medians     = the space between the two carriageways of a divided road, ended with a rounded nose
//                 a set distance back from any road that crosses it (median openings fall out of the same rule),
//   paint       = lane lines, bay lines, stop bars, crosswalks and turn arrows placed from the same numbers.
// Pure geometry, no photo. Runs in node (gen.mjs) and in the browser (the editor); pass ClipperLib in.
export function generate(D, ClipperLib) {
  const C = ClipperLib, SC = 100, df = Object.assign({ corner_radius: 9, minor_radius: 6, nose_radius: 3.8, nose_setback: 4, crosswalk_w: 3, stop_setback: 1.2, dash: [3, 9] }, D.defaults || {});
  const cov = D.coverage, M = 40;   // build this far past the coverage so nothing is cut short inside it
  const inCov = (x, z, m = 0) => cov.some((b) => x > b[0] - m && x < b[2] + m && z > b[1] - m && z < b[3] + m);
  // ---- clipper helpers (centimetre integers) ----
  const P = (pts) => pts.map(([x, z]) => ({ X: Math.round(x * SC), Y: Math.round(z * SC) }));
  const run = (type, a, b, fill = C.PolyFillType.pftNonZero) => { const c = new C.Clipper(), out = new C.Paths(); c.AddPaths(a, C.PolyType.ptSubject, true); if (b) c.AddPaths(b, C.PolyType.ptClip, true); c.Execute(type, out, fill, fill); return out; };
  const union = (a) => run(C.ClipType.ctUnion, a.map((p) => (C.Clipper.Orientation(p) ? p : p.slice().reverse())));   // raw rings: orient alike
  const U = (a) => run(C.ClipType.ctUnion, a);               // clipper results (holes already reversed)
  const diff = (a, b) => run(C.ClipType.ctDifference, a, b);
  const inter = (a, b) => run(C.ClipType.ctIntersection, a, b);
  const offset = (a, d) => { const o = new C.ClipperOffset(2, 0.25 * SC), out = new C.Paths(); o.AddPaths(a, C.JoinType.jtRound, C.EndType.etClosedPolygon); o.Execute(out, d * SC); return out; };
  const disc = (x, z, r) => [P(Array.from({ length: 48 }, (_, k) => [x + r * Math.cos(k / 48 * 2 * Math.PI), z + r * Math.sin(k / 48 * 2 * Math.PI)]))];
  const inside = (paths, x, z) => { const pt = { X: Math.round(x * SC), Y: Math.round(z * SC) }; let n = 0; for (const p of paths) if (C.Clipper.PointInPolygon(pt, p) !== 0) n++; return n % 2 === 1; };
  const area = (paths) => paths.reduce((s, p) => s + C.Clipper.Area(p), 0) / (SC * SC);

  // ---- centrelines: crop to the area, resample at 1 m, smooth, shift sideways ----
  const smooth = (A, sig) => {
    const n = A.length, h = Math.ceil(3 * sig), w = Array.from({ length: 2 * h + 1 }, (_, i) => Math.exp(-0.5 * ((i - h) / sig) ** 2));
    // pad with the end tangents so the ends do not pull in
    const at = (i) => i < 0 ? [2 * A[0][0] - A[-i][0], 2 * A[0][1] - A[-i][1]] : i >= n ? [2 * A[n - 1][0] - A[2 * n - 2 - i][0], 2 * A[n - 1][1] - A[2 * n - 2 - i][1]] : A[i];
    return A.map((_, i) => { let x = 0, z = 0, s = 0; for (let k = -h; k <= h; k++) { const q = at(Math.max(-(n - 1), Math.min(2 * n - 2, i + k))), g = w[k + h]; x += q[0] * g; z += q[1] * g; s += g; } return [x / s, z / s]; });
  };
  const resample = (pts) => {
    const out = [pts[0]]; let carry = 0;
    for (let i = 1; i < pts.length; i++) {
      const [ax, az] = pts[i - 1], [bx, bz] = pts[i], L = Math.hypot(bx - ax, bz - az); let t = 1 - carry;
      while (t <= L) { out.push([ax + (bx - ax) * t / L, az + (bz - az) * t / L]); t += 1; }
      carry = L - (t - 1);
    }
    const last = pts[pts.length - 1], q = out[out.length - 1]; if (Math.hypot(last[0] - q[0], last[1] - q[1]) > 0.3) out.push(last);
    return out;
  };
  // an alignment (straights and curves) sampled every metre; its ends pinned to their nodes
  const sampleAlign = (al) => {
    let x = al.x0, z = al.z0, h = al.h0; const P = [[x, z]];
    for (const [L, k] of al.segs) {
      const n = Math.max(1, Math.ceil(L)), ds = L / n;
      for (let i = 1; i <= n; i++) {
        const t = i * ds;
        if (Math.abs(k) < 1e-9) P.push([x + t * Math.cos(h), z + t * Math.sin(h)]);
        else { const hh = h + k * t; P.push([x + (Math.sin(hh) - Math.sin(h)) / k, z + (Math.cos(h) - Math.cos(hh)) / k]); }
      }
      const last = P[P.length - 1]; x = last[0]; z = last[1]; h += k * L;
    }
    if (al.fix) { const [a, b] = al.fix, N = P.length - 1; P.forEach((p, i) => { const u = N ? i / N : 0; p[0] += a[0] * (1 - u) + b[0] * u; p[1] += a[1] * (1 - u) + b[1] * u; }); }
    return P;
  };
  const roads = [];
  for (const r of D.roads) {
    let pts = r.pts; if (pts.length < 2) continue;
    let A, s0 = 0;
    if (r.align) {
      const S = sampleAlign(r.align), ok = S.map(([x, z]) => inCov(x, z, M + 30)); if (!ok.some(Boolean)) continue;
      const i0 = Math.max(0, ok.indexOf(true) - 1), i1 = Math.min(S.length - 1, ok.lastIndexOf(true) + 1);
      A = S.slice(i0, i1 + 1); s0 = i0;
      if (A.length < 3) continue;
    } else {
      // keep only the part near the area (plus a margin) so long carriageways stay cheap
      const ok = pts.map(([x, z]) => inCov(x, z, M + 60)); if (!ok.some(Boolean)) continue;
      let i0 = ok.indexOf(true), i1 = ok.lastIndexOf(true); i0 = Math.max(0, i0 - 1); i1 = Math.min(pts.length - 1, i1 + 1);
      for (let i = 1; i <= i0; i++) s0 += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      A = resample(pts.slice(i0, i1 + 1));
      if (A.length < 3) continue;
      A = smooth(A, r.smooth ?? (r.rank >= 3 ? 6 : 2.5));
    }
    const n = A.length, T = A.map((_, i) => { const a = A[Math.max(0, i - 1)], b = A[Math.min(n - 1, i + 1)], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; });
    const R = T.map(([tx, tz]) => [-tz, tx]);   // right of travel
    const prof = (sp, st, dflt) => { if (!sp || !sp.length) return dflt; if (st <= sp[0][0]) return sp[0][1]; for (let q = 1; q < sp.length; q++) if (st <= sp[q][0]) { const u = (st - sp[q - 1][0]) / (sp[q][0] - sp[q - 1][0]); return sp[q - 1][1] * (1 - u) + sp[q][1] * u; } return sp[sp.length - 1][1]; };
    A = A.map((p, i) => { const sh = prof(r.shift_prof, s0 + i, r.shift || 0); return [p[0] + R[i][0] * sh, p[1] + R[i][1] * sh]; });
    // curb-to-curb width (no bays) per station: measured where the photo had it, else from the lane count
    const kk = r.lanes || 1, W0 = r.oneway ? kk * (r.lane_w || 3.6) : (r.width || 9.5);
    const Wd = A.map((_, i) => { const w = prof(r.width_prof, s0 + i, W0); return Math.max(W0 * 0.8, Math.min(W0 * 1.2, w)); });
    const LW = Wd.map((w) => (r.oneway ? w / kk : w));
    const s = A.map((_, i) => s0 + i);   // stations
    roads.push({ r, A, T, R, s, n, ow: !!r.oneway, rank: r.rank ?? 2, W: Wd, LW });
  }
  const byId = new Map(roads.map((g) => [g.r.id, g]));
  // ---- junctions: which roads meet where (a road passing through gives two legs) ----
  const J = (D.junctions || []).map((j) => {
    const legs = [];
    for (const g of roads) {
      let bi = -1, bd = 1e9; g.A.forEach((p, i) => { const d = Math.hypot(p[0] - j.at[0], p[1] - j.at[1]); if (d < bd) { bd = d; bi = i; } });
      if (bd < (j.reach || 16)) legs.push({ g, i: bi });
    }
    const top = Math.max(...legs.map((l) => l.g.rank));
    return { ...j, legs, top, R: j.corner_radius ?? (legs.filter((l) => l.g.rank >= 3).length && legs.some((l) => l.g.rank < top) ? df.corner_radius : top >= 3 ? df.corner_radius + 3 : df.minor_radius) };
  }).filter((j) => j.legs.length >= 2);
  // ---- junction approach specs override the measured bays on that approach ----
  const side4 = ([tx, tz]) => { const fx = -tx, fz = -tz; return Math.abs(fx) > Math.abs(fz) ? (fx > 0 ? 'E' : 'W') : (fz > 0 ? 'S' : 'N'); };
  for (const j of J) if (j.approaches) for (const l of j.legs) {
    const g = l.g; if (!g.ow || l.i < 15) continue;                       // one-way roads heading into the junction
    const from = side4(g.T[Math.max(0, l.i - 12)]), spec = j.approaches[from]; if (!spec) continue;
    const mv = spec.split(',').map((x) => x.trim().toUpperCase()), r = g.r, sj = g.s[l.i];
    const nL = mv.filter((x) => x === 'L').length, nR = mv.filter((x) => x === 'R').length, nT = mv.length - nL - nR;
    // bays already measured on this approach give the storage length; replace them with the spec's
    const mine = (r.bays || []).filter((b) => b.from_m < sj && b.from_m > sj - 300);
    const stor = (side) => { const b = mine.find((q) => q.side === side); return b ? sj - b.from_m : (j.storage || 70); };
    const keepB = (r.bays || []).filter((b) => !mine.includes(b));
    const bw = j.bay_w || 3.4;
    const tap = (side) => (mine.find((q) => q.side === side) || {}).taper_m || 25;
    // the spec sets the lanes; the photo still sets how much pavement there is (hatching, shoulders, wide gutters)
    const meas = (side) => mine.filter((q) => q.side === side).reduce((m, q) => Math.max(m, q.width), 0);
    for (const [side, nB] of [['left', nL], ['right', nR]]) {
      if (nB) keepB.push({ side, from_m: sj - stor(side), taper_m: tap(side), width: Math.max(nB * bw, meas(side)), n: nB, spec: true });
      else if (meas(side) > 0) keepB.push({ side, from_m: sj - stor(side), taper_m: tap(side), width: meas(side), spec: true, paint: false });
    }
    r.bays = keepB; if (nT) r.lanes = nT;
    l.moves = mv; l.from = from;
  }
  // ---- divided roads: the two one-way halves of one street ----
  const pairs = [];
  for (const a of roads) for (const b of roads) {
    if (a === b || !a.ow || !b.ow || a.r.name !== b.r.name || pairs.some((p) => p.includes(a) && p.includes(b))) continue;
    // antiparallel and close: probe the middle of a
    const i = a.n >> 1; let bi = 0, bd = 1e9; b.A.forEach((p, k) => { const d = Math.hypot(p[0] - a.A[i][0], p[1] - a.A[i][1]); if (d < bd) { bd = d; bi = k; } });
    if (bd < 45 && a.T[i][0] * b.T[bi][0] + a.T[i][1] * b.T[bi][1] < -0.8) pairs.push([a, b]);
  }
  for (const [a, b] of pairs) { a.twin = b; b.twin = a; }
  // ---- turn bays: width per station on each side ----
  const smoothstep = (t) => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
  for (const g of roads) {
    const { r } = g;
    g.bayL = new Float32Array(g.n); g.bayR = new Float32Array(g.n);
    const jst = J.flatMap((j) => j.legs.filter((l) => l.g === g).map((l) => g.s[l.i])).sort((x, y) => x - y);
    for (const b of r.bays || []) {
      const tp = b.taper_m || 20, arr = b.side === 'left' ? g.bayL : g.bayR;
      if (b.dir === -1) {   // a two-way road's bay for traffic heading back down the stations, into the junction behind
        const jn = jst.filter((sj) => sj < b.from_m).pop(), end = b.to_m ?? (jn !== undefined ? jn - 8 : -1e9);
        for (let i = 0; i < g.n; i++) if (g.s[i] >= end) arr[i] = Math.max(arr[i], b.width * smoothstep(((b.from_m + tp) - g.s[i]) / tp));
        b._end = end; continue;
      }
      // a bay runs from its taper into the next junction along the road
      const jn = jst.find((sj) => sj > b.from_m);
      const end = b.to_m ?? (jn !== undefined ? jn + 8 : 1e9);
      for (let i = 0; i < g.n; i++) if (g.s[i] <= end) arr[i] = Math.max(arr[i], b.width * smoothstep((g.s[i] - (b.from_m - tp)) / tp));
      b._end = end; b._g = g;
    }
  }
  // ---- a left-turn bay takes median down to a minimum; whatever does not fit pushes the lanes outward ----
  const MINMED = df.min_median ?? 1.2;
  for (const g of roads) {
    const t = g.twin; g.push = new Float32Array(g.n); if (!t || !g.bayL.some((v) => v > 0)) continue;
    const TL = t.A.map((p, j) => [p[0] - t.R[j][0] * t.W[j] / 2, p[1] - t.R[j][1] * t.W[j] / 2]);
    const raw = new Float32Array(g.n); let j0 = 0;
    for (let i = 0; i < g.n; i++) {
      if (g.bayL[i] <= 0) continue;
      const Lb = [g.A[i][0] - g.R[i][0] * g.W[i] / 2, g.A[i][1] - g.R[i][1] * g.W[i] / 2];
      let bj = -1, bd = 1e9; for (let j = 0; j < t.n; j++) { const d = (TL[j][0] - Lb[0]) ** 2 + (TL[j][1] - Lb[1]) ** 2; if (d < bd) { bd = d; bj = j; } }
      if (bd > 40 * 40) continue;
      const gap = (Lb[0] - TL[bj][0]) * g.R[i][0] + (Lb[1] - TL[bj][1]) * g.R[i][1];   // >0: the twin lies to our left
      if (gap <= 0) continue;
      const room = Math.max(0, gap - MINMED), tb = t.bayL[bj], my = g.bayL[i];
      const allowed = tb > 0 ? room * my / (my + tb) : room;
      raw[i] = Math.max(0, my - allowed);
    }
    // spread the shift out like a taper: widest of the neighbourhood, then eased
    const W = 18, mx = Float32Array.from(raw, (_, i) => { let m = 0; for (let q = Math.max(0, i - W); q <= Math.min(g.n - 1, i + W); q++) m = Math.max(m, raw[q]); return m; });
    for (let i = 0; i < g.n; i++) { let s_ = 0, c = 0; for (let q = Math.max(0, i - W); q <= Math.min(g.n - 1, i + W); q++) { s_ += mx[q]; c++; } g.push[i] = s_ / c; }
    if (g.push.some((v) => v > 0.05)) g.A = g.A.map((p, i) => [p[0] + g.R[i][0] * g.push[i], p[1] + g.R[i][1] * g.push[i]]);
  }
  for (const g of roads) {
    const { r } = g, k = r.lanes || 1, lw = r.lane_w || 3.6;
    g.hl = Array.from({ length: g.n }, (_, i) => g.W[i] / 2 + g.bayL[i]);
    g.hr = Array.from({ length: g.n }, (_, i) => g.W[i] / 2 + g.bayR[i]);
    g.L = g.A.map((p, i) => [p[0] - g.R[i][0] * g.hl[i], p[1] - g.R[i][1] * g.hl[i]]);
    g.Rt = g.A.map((p, i) => [p[0] + g.R[i][0] * g.hr[i], p[1] + g.R[i][1] * g.hr[i]]);
    // the strip as quads (robust where the edge folds on a tight bend), unioned
    const quads = []; for (let i = 0; i < g.n - 1; i++) quads.push(P([g.L[i], g.L[i + 1], g.Rt[i + 1], g.Rt[i]]));
    g.strip = union(quads);
  }
  const strips = U(roads.flatMap((g) => g.strip));
  // ---- corners: close the gap between neighbouring legs with the junction's radius ----
  const fills = [];
  for (const j of J) {
    const D0 = disc(j.at[0], j.at[1], j.R * 2 + 30);
    const near = inter(U(j.legs.flatMap((l) => l.g.strip)), D0);
    const closed = offset(offset(near, j.R), -j.R);
    j.fill = inter(diff(closed, near), disc(j.at[0], j.at[1], j.R * 2 + 26));
    fills.push(...j.fill);
  }
  // ---- medians: between the two carriageways of a divided road, nosed back from roads that cross ----
  const medians = [];
  for (const [a, b] of pairs) {
    const raw = union([P([...a.L, ...b.L])]);
    const crossers = roads.filter((g) => g !== a && g !== b && g.rank > 0);   // driveways do not open a median
    let m = diff(raw, U([...strips]));
    const cut = U(crossers.flatMap((g) => offset(g.strip, a.r.nose_setback ?? df.nose_setback)));
    m = diff(m, cut);
    const nr = a.r.nose_radius ?? df.nose_radius;
    // round the noses; a narrow median gets a smaller radius rather than vanishing
    for (const piece of U(m).filter((p) => C.Clipper.Orientation(p))) {
      const a0 = Math.abs(C.Clipper.Area(piece)) / (SC * SC); let best = [];
      for (let rr = nr; rr >= 0.4; rr *= 0.7) { const o = offset(offset([piece], -rr), rr); if (area(o) > 0.85 * a0) { best = o; break; } }
      medians.push(...best.filter((p) => Math.abs(C.Clipper.Area(p)) / (SC * SC) > 8));
    }
  }
  for (const j of J) j.fill = diff(j.fill, U(medians));
  const covP = U(cov.map(([x0, z0, x1, z1]) => P([[x0, z0], [x1, z0], [x1, z1], [x0, z1]])).map((p) => (C.Clipper.Orientation(p) ? p : p.reverse())));
  const pave = inter(diff(U([...strips, ...fills]), U(medians)), covP);
  const paveAll = diff(U([...strips, ...fills]), U(medians));
  // ---- where each leg leaves its junction: the first station (going out) where both curbs are real curbs ----
  for (const j of J) for (const l of j.legs) {
    const g = l.g, others = U([...j.legs.filter((o) => o.g !== g).flatMap((o) => o.g.strip), ...j.fill]);
    const edgeAt = (dir) => {
      for (let i = l.i; i >= 0 && i < g.n; i += dir) {
        const p = g.L[i], q = g.Rt[i], R = g.R[i];
        // a divided road's median side is often open well back from the junction (left-turn room): judge by the outer curb
        const a = g.twin ? false : inside(others, p[0] - R[0] * 0.4, p[1] - R[1] * 0.4), b = inside(others, q[0] + R[0] * 0.4, q[1] + R[1] * 0.4);
        if (!a && !b && Math.abs(i - l.i) > 2) return i;
      }
      return null;   // the road ends inside the junction (a connector across a median)
    };
    // the crosswalk and stop line sit partway round the corner, not at its far tangent
    const pull = Math.round(0.35 * j.R);
    l.up = edgeAt(-1); l.dn = edgeAt(1);
    if (l.up !== null) l.up = Math.min(l.i - 2, l.up + pull); if (l.dn !== null) l.dn = Math.max(l.i + 2, l.dn - pull);
  }
  // the two carriageways of a divided road cross a junction side by side: line their crosswalks up
  const along = (g, i, j, ref) => (g.A[i][0] - j.at[0]) * ref[0] + (g.A[i][1] - j.at[1]) * ref[1];
  const findAt = (g, j, ref, d, from, dir) => { for (let i = from; i >= 0 && i < g.n; i += dir) if (Math.abs(along(g, i, j, ref)) >= d) return i; return null; };
  for (const j of J) for (const l of j.legs) {
    const g = l.g, t = g.twin && j.legs.find((o) => o.g === g.twin); if (!t || g.r.id > t.g.r.id) continue;
    const ref = g.T[l.i];
    // g's upstream side pairs with the twin's downstream side (they run opposite ways), and the other way round
    for (const [ka, kb] of [['up', 'dn'], ['dn', 'up']]) {
      if (l[ka] === null || t[kb] === null) continue;
      const d = Math.max(Math.abs(along(g, l[ka], j, ref)), Math.abs(along(t.g, t[kb], j, ref)));
      l[ka] = findAt(g, j, ref, d, l.i, ka === 'up' ? -1 : 1) ?? l[ka];
      t[kb] = findAt(t.g, j, ref, d, t.i, kb === 'up' ? -1 : 1) ?? t[kb];
    }
  }
  // ---- paint: drawn only from the lane plan and the centreline (Texas MUTCD sizes) ----
  // lane lines 0.15 m, dashes 3 m every 12 m (10 ft / 40 ft cycle) in one phase along the road; turn-lane lines 0.2 m
  // solid, with a dotted extension (0.6 m every 2.4 m) along the taper; solid lane lines for the last 30 m before a
  // signal; stop bars 0.6 m deep; crosswalks two 0.3 m lines 3 m apart; arrows 7.5 m and 30 m back, ONLY behind the first.
  const paint = [], symbols = [], lanes = [];
  const r2 = (v) => Math.round(v * 100) / 100;
  const at = (g, i, off) => [r2(g.A[i][0] + g.R[i][0] * off), r2(g.A[i][1] + g.R[i][1] * off)];
  const fi = (g, sv) => Math.max(0, Math.min(g.n - 1, Math.round(sv - g.s[0])));
  const DASH = { period: df.dash[0] + df.dash[1], on: df.dash[0] };
  const line = (g, i0, i1, off, kind, color = 'white', extra = {}) => {
    i0 = Math.max(0, i0); i1 = Math.min(g.n - 1, i1); if (i1 - i0 < 2) return;
    const pts = []; for (let i = i0; i <= i1; i++) { const o = typeof off === 'function' ? off(i) : off; pts.push(at(g, i, o)); }
    // dashes keep one phase along the whole road, whatever piece this is
    const ph = kind === 'dash' ? { center: r2((((-g.s[i0]) % extra.period) + extra.period) % extra.period) } : {};
    let cur = [], first = i0; const flush = () => { if (cur.length > 2) paint.push({ kind, color, pts: cur, w: 0.15, ...extra, ...ph }); cur = []; };
    for (const q of pts) { if (inCov(q[0], q[1], -0.5)) cur.push(q); else flush(); } flush();
  };
  const sym = (kind, p, f, extra = {}) => { if (inCov(p[0], p[1], -0.5)) symbols.push({ kind, x: p[0], z: p[1], fx: r2(f[0] * 1e4) / 1e4, fz: r2(f[1] * 1e4) / 1e4, back: 0, ...extra }); };
  const CW = df.crosswalk_w;
  const GLYPH = { L: 'arrow-left', R: 'arrow-right', T: 'arrow-through', TR: 'arrow-through-right', RT: 'arrow-through-right', LT: 'arrow-through-left', TL: 'arrow-through-left', LR: 'arrow-left-right' };
  let jIdx = 0;
  for (const g of roads) {
    const { r } = g, k = r.lanes || 1;
    // junction spans on this road: [a, b] station indices with no lane paint (box, crosswalk, stop bar)
    const spans = [];
    for (const j of J) for (const l of j.legs) if (l.g === g) {
      const cw = j.crosswalks ? CW + 0.6 : 0;
      const stopHere = (j.control === 'signal' || (j.control === 'minor_stop' && g.rank < j.top) || j.control === 'all_stop');
      const a = l.up === null ? 0 : Math.max(0, l.up - Math.ceil(cw + (stopHere ? df.stop_setback + 0.6 : 0)));
      const b = l.dn === null ? g.n - 1 : Math.min(g.n - 1, l.dn + Math.ceil(cw));
      spans.push({ a, b, j, l, stopHere, cw, signal: j.control === 'signal' });
    }
    spans.sort((x, y) => x.a - y.a);
    const dead = new Uint8Array(g.n); for (const sp of spans) for (let i = sp.a; i <= sp.b; i++) dead[i] = 1;
    const live = []; let st = -1; for (let i = 0; i <= g.n; i++) { const d = i === g.n || dead[i]; if (!d && st < 0) st = i; if (d && st >= 0) { live.push([st, i - 1]); st = -1; } }
    const spanAt = (i) => spans.find((sp) => sp.a === i + 1);      // the junction a live piece runs into
    // crosswalks and stop bars
    for (const sp of spans) {
      const { j, l } = sp, sides = [];
      if (l.up !== null) sides.push([l.up, -1]); if (l.dn !== null) sides.push([l.dn, 1]);
      for (const [ie, dir] of sides) {
        const inbound = dir === -1;
        if (j.crosswalks) {
          const ic = fi(g, g.s[ie] + dir * (0.3 + CW / 2));
          const lo = -g.hl[ic] + 0.1, hi = g.hr[ic] - 0.1, mid = (lo + hi) / 2;
          if ((j.crosswalk_style || df.crosswalk_style || 'continental') === 'lines') {
            for (const d of [-(CW / 2 - 0.15), CW / 2 - 0.15]) { const q = fi(g, g.s[ic] + d); sym('bar', at(g, q, mid), g.T[q], { w: r2(hi - lo), d: 0.3 }); }
          } else {
            // high-visibility (continental) crosswalk: 0.6 m bars, 0.6 m apart, running along the road, 3 m long
            for (let o = lo + 0.4; o <= hi - 0.3; o += 1.2) sym('bar', at(g, ic, o), [g.R[ic][0], g.R[ic][1]], { w: CW, d: 0.6 });
          }
        }
        if (!sp.stopHere || (g.ow && !inbound)) continue;
        const is = fi(g, g.s[ie] + dir * ((j.crosswalks ? CW + 0.6 : 0.3) + df.stop_setback));
        if (is <= 0 || is >= g.n - 1) continue;
        const f = inbound ? g.T[is] : [-g.T[is][0], -g.T[is][1]];
        const half = g.ow ? null : (g.rank >= 3 && (r.width || 0) >= 13 ? 1.8 : 0.15);
        const lo = g.ow ? -g.hl[is] + 0.15 : inbound ? half : -g.hr[is] + 0.3, hi = g.ow ? g.hr[is] - 0.15 : inbound ? g.hr[is] - 0.3 : -half;
        sym('bar', at(g, is, (lo + hi) / 2), f, { w: r2(hi - lo), d: 0.6 });
      }
    }
    // concrete joints: sawn lines across each road every 4.5 m (on the same stations along the whole road) and
    // along every lane boundary; drawn as thin dark lines, under the paint
    if (g.rank >= 1 && r.surface !== 'asphalt') {
      const J_ = { w: 0.05 };
      for (const [i0, i1] of live) {
        for (let i = i0; i <= i1; i++) {
          if (Math.round(g.s[i]) % 9 !== 0 && Math.round(g.s[i]) % 9 !== 5) continue;   // 4.5 m apart (stations are whole metres)
          const a = at(g, i, -g.hl[i] + 0.05), b = at(g, i, g.hr[i] - 0.05);
          if (inCov(a[0], a[1], -0.5) && inCov(b[0], b[1], -0.5)) paint.push({ kind: 'solid', color: 'joint', pts: [a, b], ...J_ });
        }
        if (g.ow) { for (let q = 1; q < k; q++) line(g, i0, i1, (i) => -g.W[i] / 2 + q * g.LW[i], 'solid', 'joint', J_); for (const sg of [-1, 1]) line(g, i0, i1, (i) => sg * g.W[i] / 2, 'solid', 'joint', J_); }
        else { const nl = Math.max(1, Math.round((r.width || 9.5) / 3.6)); for (let q = 1; q < nl; q++) line(g, i0, i1, (i) => -g.W[i] / 2 + q * g.W[i] / nl, 'solid', 'joint', J_); }
      }
    }
    if (g.ow) {
      for (const [i0, i1] of live) {
        const into = spanAt(i1), sig = into && into.signal && into.l.up !== null;
        // through-lane lines: dashed, solid for the last 30 m before a signal
        for (let q = 1; q < k; q++) {
          const off = (i) => -g.W[i] / 2 + q * g.LW[i];
          if (sig && i1 - i0 > 40) { line(g, i0, i1 - 30, off, 'dash', 'white', DASH); line(g, i1 - 30, i1, off, 'solid'); }
          else line(g, i0, i1, off, 'dash', 'white', DASH);
        }
        // turn lanes: solid 0.2 m line along the full-width part, dotted along the taper
        for (const [side, arr, sgn] of [['left', g.bayL, -1], ['right', g.bayR, 1]]) {
          const laned = (r.bays || []).filter((b) => b.side === side && b.paint !== false);
          if (!laned.length) continue;
          const fullW = Math.max(...laned.map((b) => b.width));
          let a = -1;
          for (let i = i0; i <= i1 + 1; i++) {
            const on = i <= i1 && arr[i] > 0.15 * fullW;
            if (on && a < 0) a = i;
            if (!on && a >= 0) {
              // [a, i-1] is one bay: its full-width part solid, the run-in dotted
              let runW = 0; for (let q = a; q < i; q++) runW = Math.max(runW, arr[q]);
              if (runW < 2.4) { a = -1; continue; }      // a slight widening (gutter, shoulder) is not a lane
              let f0 = a; while (f0 < i - 1 && arr[f0] < 0.9 * runW) f0++;
              const off = (q) => sgn * g.W[q] / 2;
              if (f0 - a > 3) line(g, Math.max(a, f0 - 15), f0, off, 'dash', 'white', { period: 2.4, on: 0.6 });   // dotted run-in: the last 15 m of the taper at most
              line(g, f0, i - 1, off, 'solid', 'white', { w: 0.2 });
              // two or more turn lanes side by side: dashed lines between them
              const nB = Math.max(1, Math.round(runW / 3.3));
              for (let m = 1; m < nB; m++) line(g, f0, i - 1, (q) => sgn * (g.W[q] / 2 + m * arr[q] / nB), 'dash', 'white', DASH);
              a = -1;
            }
          }
        }
      }
      // arrows: every approach gets a lane plan (the junction's spec, else its turn lanes + through lanes)
      for (const sp of spans) {
        if (sp.l.up === null || sp.a < 3) continue;
        const ie = sp.a - 1, hw = g.W[ie] / 2, lwi = g.LW[ie];
        const nLb = g.bayL[ie] > 2.4 ? Math.max(1, Math.round(g.bayL[ie] / 3.3)) : 0, nRb = g.bayR[ie] > 2.4 && (r.bays || []).some((b) => b.side === 'right' && b.paint !== false) ? Math.max(1, Math.round(g.bayR[ie] / 3.3)) : 0;
        const mv = sp.l.moves || [...Array(nLb).fill('L'), ...Array(k).fill('T'), ...Array(nRb).fill('R')];
        const nL = mv.filter((x) => x === 'L').length, nR = mv.filter((x) => x === 'R').length;
        const wl = nL ? g.bayL[ie] / nL : 0, wr = nR ? g.bayR[ie] / nR : 0;
        mv.forEach((m, q) => {
          const turnOnly = m === 'L' || m === 'R';
          if (!turnOnly && !sp.signal && !sp.l.moves) return;      // unsignalised: arrows only in the turn lanes
          const off = q < nL ? -(hw + (nL - q - 0.5) * wl) : q < mv.length - nR ? -hw + (q - nL + 0.5) * lwi : hw + (q - (mv.length - nR) + 0.5) * wr;
          const arr = q < nL ? g.bayL : q >= mv.length - nR ? g.bayR : null;
          const ok = (i) => i > 0 && !dead[i] && (!arr || arr[i] > 0.9 * (q < nL ? g.bayL[ie] : g.bayR[ie]));
          const kd = GLYPH[m] || 'arrow-through';
          if (ok(ie - 8)) sym(kd, at(g, ie - 8, off), g.T[ie - 8]);
          if (turnOnly && ok(ie - 12)) sym('only', at(g, ie - 12, off), g.T[ie - 12]);
          if (ok(ie - 32)) sym(kd, at(g, ie - 32, off), g.T[ie - 32]);
        });
      }
      // through-lane centres (the game's car follows these)
      for (let q = 0; q < k; q++) {
        const pts = []; for (let i = 0; i < g.n; i++) { const p = at(g, i, -g.W[i] / 2 + (q + 0.5) * g.LW[i]); if (inCov(p[0], p[1], 10)) pts.push(p); }
        if (pts.length > 2) lanes.push({ role: 'through', j: jIdx, pts });
      }
    } else if (g.rank >= 3) {
      // undivided collector/arterial: a two-way left-turn lane when there is room, else a double yellow centre line
      const twl = (r.centre || ((r.width || 0) >= 13 ? 'twltl' : 'double')) === 'twltl', c = twl ? 1.8 : 0.15;
      const perDir = Math.max(1, Math.round(((r.width || 9.5) / 2 - c) / 3.6));
      for (const [i0, i1] of live) {
        if (twl) for (const sg of [-1, 1]) { line(g, i0, i1, sg * (c + 0.1), 'solid', 'yellow', { w: 0.12 }); line(g, i0, i1, sg * (c - 0.12), 'dash', 'yellow', { ...DASH, w: 0.12 }); }
        else { line(g, i0, i1, -0.12, 'solid', 'yellow', { w: 0.11 }); line(g, i0, i1, 0.12, 'solid', 'yellow', { w: 0.11 }); }
        for (let q = 1; q < perDir; q++) for (const sg of [-1, 1]) line(g, i0, i1, (i) => sg * (c + q * (g.W[i] / 2 - c) / perDir), 'dash', 'white', DASH);
        if (twl) for (let i = i0 + 25; i < i1 - 25; i += 70) { sym('arrow-left', at(g, i, 0), g.T[i]); sym('arrow-left', at(g, i + 9, 0), [-g.T[i + 9][0], -g.T[i + 9][1]]); }
      }
      // lane centres both ways (each list in its own direction of travel)
      for (let q = 0; q < perDir; q++) for (const sg of [1, -1]) {
        const pts = []; for (let i = 0; i < g.n; i++) { const p = at(g, i, sg * (c + (q + 0.5) * (g.W[i] / 2 - c) / perDir)); if (inCov(p[0], p[1], 10)) pts.push(p); }
        if (pts.length > 2) lanes.push({ role: 'through', j: jIdx, pts: sg > 0 ? pts : pts.reverse() });
      }
    }
    jIdx++;
  }
  // ---- out: rings as even-odd outlines (outer edges and holes as drawn) ----
  const rings = pave.map((p) => p.map((q) => [r2(q.X / SC), r2(q.Y / SC)]));
  return { coverage: cov, exclude: [], rings, paint, symbols, lane_centres: lanes, source: 'procedural road design',
    debug: { medians: medians.map((p) => p.map((q) => [q.X / SC, q.Y / SC])), fills: fills.map((p) => p.map((q) => [q.X / SC, q.Y / SC])), junctions: J.map((j) => ({ id: j.id, at: j.at, R: j.R, legs: j.legs.map((l) => ({ road: l.g.r.id, up: l.up, dn: l.dn })) })), area: area(paveAll) } };
}
