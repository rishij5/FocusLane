import * as THREE from 'three';
import { pointAt, profileSampler, roadY } from './network.js';

// R2: pavement markings from rules (Texas MUTCD), laid as thin paint geometry over the street network.
// Signalized junctions: a continental crosswalk on every leg (it lands between the sidewalk corners) and a
// stop bar across the incoming lanes behind it. Stop signs: a stop bar on the controlled legs.
// Lanes tagged with turn:lanes get turn arrows, with ONLY on turn-only lanes.

const PAINT_Y = 0.12;   // above roadY; the ribbons sit 0.07 up and are linear between their vertices

// ---- glyphs, in a lane-local frame: x to the driver's right, y in the direction of travel (metres) ----
const stroke = (out, pts, w) => {
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
    let dx = bx - ax, dy = by - ay; const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
    const nx = -dy * w / 2, ny = dx * w / 2;
    // extend each piece by half a width so joints close
    const ex = dx * w / 2, ey = dy * w / 2;
    const a = [ax - ex + nx, ay - ey + ny], b = [ax - ex - nx, ay - ey - ny], c = [bx + ex + nx, by + ey + ny], d = [bx + ex - nx, by + ey - ny];
    out.push(a, b, c, b, d, c);
  }
};
const tri = (out, a, b, c) => out.push(a, b, c);
const arc = (cx, cy, r, a0, a1, n = 8) => Array.from({ length: n + 1 }, (_, i) => { const a = a0 + (a1 - a0) * i / n; return [cx + Math.cos(a) * r, cy + Math.sin(a) * r]; });

const W = 0.16;
// arrowheads: a triangle at p pointing along d (unit), len long, wid wide
const head = (o, p, d, len, wid) => { const n = [d[1], -d[0]]; tri(o, [p[0] + n[0] * wid / 2, p[1] + n[1] * wid / 2], [p[0] - n[0] * wid / 2, p[1] - n[1] * wid / 2], [p[0] + d[0] * len, p[1] + d[1] * len]); };
// MUTCD-style elongated arrows (so they read at a driver's shallow angle): 0.25 m shaft, 1.0 m wide head, ~5.4 m long
const SW = 0.25;
function arrowThrough(o) { stroke(o, [[0, 0], [0, 3.9]], SW); head(o, [0, 3.85], [0, 1], 1.55, 1.0); }
function turnBranch(o, side, y0) {   // from the shaft at y0: a bend of 60 degrees, then the head along the new heading
  const r = 1.0, a0 = side > 0 ? Math.PI : 0, a1 = side > 0 ? Math.PI - Math.PI / 3 : Math.PI / 3;
  const pts = arc(side * r, y0, r, a0, a1, 8); stroke(o, pts, SW);
  const e = pts[pts.length - 1], d = [side * Math.sin(Math.PI / 3), Math.cos(Math.PI / 3)];
  stroke(o, [e, [e[0] + d[0] * 0.5, e[1] + d[1] * 0.5]], SW);
  head(o, [e[0] + d[0] * 0.45, e[1] + d[1] * 0.45], d, 1.3, 0.95);
}
function arrowTurn(o, side) { stroke(o, [[0, 0], [0, 2.4]], SW); turnBranch(o, side, 2.4); }
function arrowThroughTurn(o, side) { arrowThrough(o); turnBranch(o, side, 1.3); }
function arrowLeftRight(o) { stroke(o, [[0, 0], [0, 2.4]], SW); turnBranch(o, -1, 2.4); turnBranch(o, 1, 2.4); }
const GLYPH = {
  O: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
  N: [[[0, 0], [0, 1]], [[0, 1], [1, 0]], [[1, 0], [1, 1]]],
  L: [[[0, 1], [0, 0], [1, 0]]],
  Y: [[[0, 1], [0.5, 0.5]], [[1, 1], [0.5, 0.5]], [[0.5, 0.5], [0.5, 0]]],
};
function word(o, text) {   // tall letters (2.4 m) so they read at a shallow angle
  const cw = 0.42, ch = 2.4, gap = 0.16, total = text.length * cw + (text.length - 1) * gap;
  [...text].forEach((ch0, i) => {
    const x0 = -total / 2 + i * (cw + gap);
    for (const line of GLYPH[ch0]) stroke(o, line.map(([x, y]) => [x0 + x * cw, y * ch]), 0.13);
  });
}

export function buildMarkings(plan) {
  const pos = [];
  const o = {};
  // stamp local-frame triangles at a point with forward (fx, fz)
  const stamp = (local, px, pz, fx, fz) => {
    const rx = -fz, rz = fx;
    for (const [lx, ly] of local) { const x = px + rx * lx + fx * ly, z = pz + rz * lx + fz * ly; pos.push(x, roadY(x, z) + PAINT_Y, z); }
  };
  const quad = (local) => local;
  const st = { legs: 0, sig: 0, bars: 0, arrows: 0, noLanes: 0, mism: 0, ex: [] };
  // stretches whose paint was read off the photo: the map-derived paint stays out of them
  const painted = (plan.pave || []).filter((a) => a.paint && a.paint.length);
  const inPainted = (x, z) => painted.some((a) => a.covers(x, z));

  for (const J of plan.junctions) {
    for (const f of J.ends) {
      const c = f.e.c, at = f.e.at;
      if (c.minor || inPainted(J.cx, J.cz)) continue;
      const samp = profileSampler(c);
      const sAt = (dist) => (at === 0 ? dist : c.len - dist);   // chain s at a distance from the junction's centre side
      const room = c.len - c.cut[0] - c.cut[1];
      if (room < 6) continue;
      samp(sAt(f.t + 2), o);
      const hp = o.hp, nf = o.nf, nb = o.nb, two = nb > 0;
      const lw = (hp - 0.1) * 2 / Math.max(1, nf + nb), c0 = two ? (nb - nf) * 0.5 * lw : -hp + 0.1;
      // incoming lanes: forward lanes arrive at the far end (at 1), backward lanes at the start (at 0)
      const inN = at === 1 ? nf : nb;
      const inSide = at === 1 ? 1 : -1;      // which way from the centre line the incoming lanes lie (chain frame)
      const fwdSign = at === 1 ? 1 : -1;     // incoming travel direction along the chain
      const lanes = []; // [x offset of the lane centre in the chain frame]
      for (let i = 0; i < inN; i++) lanes.push(two ? c0 + inSide * lw * (i + 0.5) : c0 + lw * (i + 0.5));
      if (!two && at === 0) lanes.length = 0;   // one-way leaving the junction

      // crosswalk across the whole leg (signals only)
      if (J.signal) {
        const sMid = sAt(f.t + 2.2); samp(sMid, o);
        const tx = o.tx, tz = o.tz, loc = [];
        for (let x = -o.hp + 0.4; x <= o.hp - 0.3; x += 1.2) quad(loc).push([x - 0.3, -1.5], [x + 0.3, -1.5], [x - 0.3, 1.5], [x + 0.3, -1.5], [x + 0.3, 1.5], [x - 0.3, 1.5]);
        // chain-frame x: right = (-tz, tx); local frame here uses forward = chain direction
        const fx0 = at === 0 ? f.d[0] : -f.d[0], fz0 = at === 0 ? f.d[1] : -f.d[1];   // square to the leg, not to a local kink
        stamp(loc.map(([x, y]) => [x, y]), o.x, o.z, fx0, fz0);
      }
      // stop bar across the incoming lanes
      st.legs++; if (J.signal) st.sig++; if (J.signal && !lanes.length) { st.noLanes++; if (st.ex.length < 6) st.ex.push([at, nf, nb, two, Math.round(J.cx), Math.round(J.cz), c.prof[0].cls]); }
      if (lanes.length && (J.signal || J.stopEnds.has(f))) { st.bars++;
        const d = f.t + (J.signal ? 4.6 : 1.0); samp(sAt(d), o);
        const xa = Math.min(...lanes) - lw / 2 + (two ? 0.15 : 0.2), xb = Math.max(...lanes) + lw / 2 - 0.25;
        stamp([[xa, -0.3], [xb, -0.3], [xa, 0.3], [xb, -0.3], [xb, 0.3], [xa, 0.3]], o.x, o.z, at === 0 ? f.d[0] : -f.d[0], at === 0 ? f.d[1] : -f.d[1]);
      }
    }
  }

  // turn arrows from turn:lanes, at the downstream end of every stretch that carries them
  for (const c of plan.chains) {
    if (c.internal || c.minor) continue;
    const samp = profileSampler(c);
    for (const dir of [1, -1]) {
      const key = (pr) => (dir > 0 ? pr.tf : pr.tb).join('|');
      let i = 0;
      while (i < c.steps.length) {
        const k0 = key(c.prof[i]); let j2 = i; while (j2 + 1 < c.steps.length && key(c.prof[j2 + 1]) === k0) j2++;
        const a = c.cum[i], b = c.cum[j2 + 1]; i = j2 + 1;
        if (!k0.replace(/\|/g, '').replace(/none/g, '')) continue;
        const turns = k0.split('|');
        const lo = Math.max(a, c.cut[0]), hi = Math.min(b, c.len - c.cut[1]); if (hi - lo < 10) continue;
        const endJ = dir > 0 ? (hi >= c.len - c.cut[1] - 0.5 ? c.endJ[1] : null) : (lo <= c.cut[0] + 0.5 ? c.endJ[0] : null);
        const gap = endJ && endJ.signal ? 9.5 : 3.5;     // clear of the crosswalk and stop bar
        for (let rep = 0; rep < 3; rep++) {
          const dHead = gap + rep * 30; if (dHead + 9 > hi - lo) break;
          const sHead = dir > 0 ? hi - dHead : lo + dHead, sTail = sHead - dir * 7.4;
          samp(sTail, o);
          if (inPainted(o.x, o.z)) continue;     // a designed or photo-read stretch carries its own arrows
          const n = o.nf + o.nb, lw = (o.hp - 0.1) * 2 / Math.max(1, n), two = o.nb > 0, c0 = two ? (o.nb - o.nf) * 0.5 * lw : -o.hp + 0.1;
          const nIn = dir > 0 ? o.nf : o.nb; if (turns.length !== nIn) { st.mism++; break; }
          for (let k = 0; k < nIn; k++) {
            const v = turns[k] || ''; if (!v || v === 'none') continue;
            const L = /left|reverse/.test(v), R = /right/.test(v), T = /through/.test(v);
            if (!L && !R && !T) continue;
            // lane k counted from the driver's left
            const x = dir > 0 ? (two ? c0 + lw * (k + 0.5) : c0 + lw * (k + 0.5)) : c0 - lw * (k + 0.5);
            const glyph = [];
            if (T) arrowThrough(glyph);
            if (L) arrowTurn(glyph, -1);
            if (R) arrowTurn(glyph, 1);
            stamp(glyph.map(([gx, gy]) => [gx, gy * 1.6]), o.x + o.rx * x, o.z + o.rz * x, o.tx * dir, o.tz * dir); st.arrows++;   // elongated for a driver's low view
            if (!T && rep === 0) {
              const q = samp(sHead + dir * 0.7, {});
              const wl = []; word(wl, 'ONLY');
              stamp(wl, q.x + q.rx * x, q.z + q.rz * x, q.tx * dir, q.tz * dir);
            }
          }
        }
      }
    }
  }
  // lane lines, centre lines and edge lines as paint strips (the unified pavement carries no paint of its own)
  const yel = [], jnt = [];   // jnt: concrete joints (sawn lines), drawn darker than the slab
  for (const c of plan.chains) {
    if (c.internal || c.minor || (plan.keep && !plan.keep.has(c))) continue;
    const s0 = c.cut[0] + 0.5, s1 = c.len - c.cut[1] - 0.5; if (s1 - s0 < 2) continue;
    const samp = profileSampler(c), A = {}, B = {};
    const STEP = 1.5, n = Math.ceil((s1 - s0) / STEP);
    for (let k = 0; k < n; k++) {
      const sa = s0 + (s1 - s0) * k / n, sb = s0 + (s1 - s0) * (k + 1) / n, sm = (sa + sb) / 2;
      samp(sa, A); samp(sb, B);
      if (inPainted(A.x, A.z)) continue;
      const nf = A.nf, nb = A.nb, mk = A.mark, hp = A.hp, lw = (hp - 0.1) * 2 / Math.max(1, nf + nb);
      if (mk === 2) continue;   // residential streets carry no lines
      const c0 = mk === 1 ? -hp + 0.1 : (nb - nf) * 0.5 * lw;
      const dash = (sm / 12) % 1 < 0.25, solid = A.sol;
      const strip = (off, w, list) => {
        const ax = A.x + A.rx * off, az = A.z + A.rz * off, bx = B.x + B.rx * (off + B.hp - hp), bz = B.z + B.rz * (off + B.hp - hp);   // follow width changes
        const ex = A.rx * w / 2, ez = A.rz * w / 2, fx = B.rx * w / 2, fz = B.rz * w / 2;
        for (const [x, z] of [[ax - ex, az - ez], [bx - fx, bz - fz], [ax + ex, az + ez], [bx - fx, bz - fz], [bx + fx, bz + fz], [ax + ex, az + ez]]) list.push(x, roadY(x, z) + PAINT_Y - 0.01, z);
      };
      if (mk === 0) { strip(c0 - 0.14, 0.11, yel); strip(c0 + 0.14, 0.11, yel); }
      else strip(-hp + 0.35, 0.12, yel);
      // white lane lines between same-direction lanes
      if (dash || solid) {
        for (let q = 1; q < nf; q++) strip(c0 + q * lw, 0.11, pos);
        if (mk === 0) for (let q = 1; q < nb; q++) strip(c0 - q * lw, 0.11, pos);
      }
      if (A.edge) { strip(hp - 0.35, 0.12, pos); if (mk === 0) strip(-hp + 0.35, 0.12, pos); }
    }
  }
  // photo-read lines: dashes 3 m on / 9 m off (10 ft / 30 ft), or solid
  for (const a of painted) for (const l of a.paint) {
    const P = l.pts, w = l.w || 0.12, list = l.color === 'yellow' ? yel : l.color === 'joint' ? jnt : pos, on = l.on || 3; let acc = 0;
    for (let i = 0; i < P.length - 1; i++) {
      const [ax, az] = P[i], [bx, bz] = P[i + 1], L = Math.hypot(bx - ax, bz - az); if (L < 1e-3) continue;
      const nx = -(bz - az) / L * w / 2, nz = (bx - ax) / L * w / 2, STEPS = Math.max(1, Math.ceil(L / (l.kind === 'dash' && on < 1 ? 0.15 : 0.5)));
      for (let k = 0; k < STEPS; k++) {
        const s0 = acc + L * k / STEPS, s1 = acc + L * (k + 1) / STEPS;
        if (l.kind === 'dash') { const P0 = l.period || 12, ph = ((((s0 + s1) / 2 - (l.center || 0) + on / 2) % P0) + P0) % P0; if (ph > on) continue; }
        const x0 = ax + (bx - ax) * k / STEPS, z0 = az + (bz - az) * k / STEPS, x1 = ax + (bx - ax) * (k + 1) / STEPS, z1 = az + (bz - az) * (k + 1) / STEPS;
        for (const [x, z] of [[x0 - nx, z0 - nz], [x1 - nx, z1 - nz], [x0 + nx, z0 + nz], [x1 - nx, z1 - nz], [x1 + nx, z1 + nz], [x0 + nx, z0 + nz]]) list.push(x, roadY(x, z) + PAINT_Y - 0.01, z);
      }
      acc += L;
    }
  }
  // photo-read symbols: turn arrows, words, stop bars (positions and turn direction from the photo)
  for (const a of painted) for (const m of a.symbols || []) {
    const loc = [], back = m.back ?? (m.kind === 'only' ? 1.2 : m.kind === 'stopbar' || m.kind === 'bar' ? 0 : 1.7);   // older photo-read symbols sit 1.7 m ahead of their glyph tail
    if (m.kind === 'arrow-right') arrowTurn(loc, 1);
    else if (m.kind === 'arrow-left') arrowTurn(loc, -1);
    else if (m.kind === 'arrow-through') arrowThrough(loc);
    else if (m.kind === 'arrow-through-right') arrowThroughTurn(loc, 1);
    else if (m.kind === 'arrow-through-left') arrowThroughTurn(loc, -1);
    else if (m.kind === 'arrow-left-right') arrowLeftRight(loc);
    else if (m.kind === 'only') word(loc, 'ONLY');
    else if (m.kind === 'stopbar' || m.kind === 'bar') { const h = (m.w || 3.4) / 2 - (m.kind === 'bar' ? 0 : 0.1), dd = (m.d || 0.44) / 2; loc.push([-h, -dd], [h, -dd], [-h, dd], [h, -dd], [h, dd], [-h, dd]); }
    stamp(loc, m.x - m.fx * back, m.z - m.fz * back, m.fx, m.fz);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  // faces up whatever the stamping order
  const P = g.attributes.position.array;
  for (let i = 0; i < P.length; i += 9) {
    const ny = (P[i + 6] - P[i]) * (P[i + 5] - P[i + 2]) - (P[i + 8] - P[i + 2]) * (P[i + 3] - P[i]);
    if (ny < 0) for (let k = 0; k < 3; k++) { const t = P[i + 3 + k]; P[i + 3 + k] = P[i + 6 + k]; P[i + 6 + k] = t; }
  }
  const nor = new Float32Array(P.length); for (let i = 1; i < nor.length; i += 3) nor[i] = 1;
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.computeBoundingSphere();
  const mat = new THREE.MeshStandardMaterial({ color: 0xe8e6df, roughness: 0.62, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  const mesh = new THREE.Mesh(g, mat); mesh.receiveShadow = true; mesh.renderOrder = -2;
  mesh.userData.stats = st; window.__mk = st;
  const grp = new THREE.Group(); grp.add(mesh);
  const extra = (arr, color, rough) => {
    if (!arr.length) return;
    const g2 = new THREE.BufferGeometry(); g2.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    const P2 = g2.attributes.position.array; for (let i = 0; i < P2.length; i += 9) { const ny = (P2[i + 6] - P2[i]) * (P2[i + 5] - P2[i + 2]) - (P2[i + 8] - P2[i + 2]) * (P2[i + 3] - P2[i]); if (ny < 0) for (let k = 0; k < 3; k++) { const t = P2[i + 3 + k]; P2[i + 3 + k] = P2[i + 6 + k]; P2[i + 6 + k] = t; } }
    const n2 = new Float32Array(arr.length); for (let i = 1; i < n2.length; i += 3) n2[i] = 1; g2.setAttribute('normal', new THREE.BufferAttribute(n2, 3)); g2.computeBoundingSphere();
    const m2 = new THREE.MeshStandardMaterial({ color, roughness: rough, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
    const me = new THREE.Mesh(g2, m2); me.receiveShadow = true; me.renderOrder = -3; grp.add(me);
  };
  extra(jnt, 0x4d4b47, 0.95);
  extra(yel, 0xd9a21e, 0.6);
  return grp;
}
