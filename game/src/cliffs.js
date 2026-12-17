import * as THREE from 'three';
import { mulberry32, n2, smooth, lerp } from './noise.js';
import { road, roadAt, shaped, ROAD_HALF } from './world.js';

// Road-cut limestone faces. Edwards Plateau cuts are near-vertical walls of horizontal beds:
// hard limestone beds stand proud, softer marly beds weather back, vertical joints break each bed
// into blocks, and runoff leaves dark streaks. The wall is a strip mesh that follows the terrain
// profile of the cut (from shaped()) and sits just in front of it, so the terrain never pokes through.

// ---- bedding: horizontal beds in world height, irregular thickness ----
const BED0 = -400, BEDS = [];
{
  const r = mulberry32(4242);
  let y = BED0;
  while (y < 900) {
    const hard = r() < 0.62;
    const th = hard ? 0.28 + r() * r() * 1.5 : 0.12 + r() * 0.45;
    BEDS.push({
      bot: y, th, hard,
      prot: hard ? 0.06 + r() * 0.22 : -(0.1 + r() * 0.2),
      js: hard ? 0.5 + r() * 1.6 : 0.4 + r() * 0.8,       // joint spacing (Edwards limestone is closely jointed)
      jo: r() * 10,
      // pale gray-white limestone, occasional buff/cream beds; marly beds a little darker
      tint: hard ? (r() < 0.55 ? [0.82, 0.81, 0.78] : r() < 0.6 ? [0.76, 0.75, 0.72] : [0.82, 0.77, 0.67])
                 : [0.66, 0.64, 0.59],
      rough: 0.6 + r() * 0.8,
    });
    y += th;
  }
}
function bedAt(y) {
  // beds are ~0.5 m on average: binary search
  let lo = 0, hi = BEDS.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (BEDS[m].bot <= y) lo = m; else hi = m - 1; }
  return lo;
}
const hash2 = (a, b) => { let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };

// lateral displacement (m, + toward the road) and a colour for a point on the face
function face(sw, y, side, outCol) {
  // bed contacts pinch and swell a little along the cut
  const yw = y + 0.07 * n2(sw * 0.12 + side * 17, y * 0.08) + 0.03 * n2(sw * 0.6, y * 0.5);
  const i = bedAt(yw), b = BEDS[i];
  y = yw;
  const t = (y - b.bot) / b.th, edge = Math.min(t, 1 - t) * b.th;
  let disp = b.prot * (0.7 + 0.6 * (n2(sw * 0.06 + i * 13.1, i * 7.3 + side) * 0.5 + 0.5));
  if (b.hard) disp -= 0.07 * (1 - smooth(0, 0.14, edge));                 // rounded bed edges
  else disp += 0.03 * Math.sin(t * Math.PI);                              // soft beds bulge slightly
  // vertical joints: block-to-block offsets and narrow crevices
  const J = b.js, u = (sw + b.jo) / J, jc = Math.floor(u), jf = u - jc;
  const blk = hash2(i * 7 + (side > 0 ? 1 : 0), jc);
  disp += (blk - 0.5) * (b.hard ? 0.32 : 0.1);
  disp -= (b.hard ? 0.16 : 0.07) * (1 - smooth(0.02, 0.12, Math.min(jf, 1 - jf) * J));
  // block faces are slightly tilted planes (fracture surfaces), not blobs
  disp += (hash2(i, jc * 3 + 1) - 0.5) * 0.18 * (jf - 0.5) * (b.hard ? 1 : 0.4);
  // break-outs: patches where blocks fell away across several beds, leaving a flat fracture surface
  const bo = n2(sw * 0.16 + side * 5, y * 0.22) * 0.6 + n2(sw * 0.45, y * 0.6) * 0.4;
  if (bo > 0.32) disp = lerp(disp, -0.12 - (bo - 0.32) * 0.5 + 0.03 * n2(sw * 2.3, y * 2.1), smooth(0.32, 0.4, bo));
  // big undulation of the face + fine fracture roughness
  disp += 0.14 * n2(sw * 0.045 + side * 31, y * 0.05);
  disp += b.rough * (0.03 * n2(sw * 1.9, y * 2.3) + 0.016 * n2(sw * 5.1 + 3, y * 6.2));
  if (outCol) {
    const tn = b.tint, v = 0.94 + 0.12 * hash2(i * 13, jc) + 0.08 * n2(sw * 0.3, y * 0.4);
    // dark runoff streaks hanging down the face, iron staining in places
    const streak = smooth(0.25, 0.75, n2(sw * 0.9 + side * 7, y * 0.04) * 0.5 + 0.5) * smooth(0.3, 0.7, n2(sw * 0.17, side) * 0.5 + 0.5);
    const iron = smooth(0.55, 0.85, n2(sw * 0.11 + 9, y * 0.2) * 0.5 + 0.5) * 0.5;
    const dk = 1 - streak * 0.38;
    outCol[0] = tn[0] * v * dk * (1 + iron * 0.06);
    outCol[1] = tn[1] * v * dk * (1 - iron * 0.04);
    outCol[2] = tn[2] * v * dk * (1 - iron * 0.16);
    // recessed soft beds and crevices hold dark soil/shadow
    const rec = smooth(0.0, -0.25, disp - b.prot * 0.3);
    for (let k = 0; k < 3; k++) outCol[k] *= 1 - rec * 0.25;
  }
  return disp;
}

export function buildCliffs(material, LOW) {
  const group = new THREE.Group();
  const DSW = LOW ? 0.34 : 0.2, ROWS = LOW ? 46 : 84, PRO = 0.06;
  const { len } = road;
  const NS = Math.floor(len / DSW);
  const s = {}, o = {}, col = new THREE.Color(), cc = [0, 0, 0];
  let verts = 0;
  for (const side of [-1, 1]) {
    // 1) per column: steepness of the cut and its terrain profile
    const cols = new Array(NS);
    for (let c = 0; c < NS; c++) {
      roadAt(c * DSW, s);
      const ry = s.y - 0.3, dProbe = ROAD_HALF + 3.0;
      shaped(s.x + s.rx * dProbe * side, s.z + s.rz * dProbe * side, dProbe, ry, o);
      cols[c] = o.steep > 0.02 ? { w: o.steep } : null;
    }
    // 2) contiguous runs (padded so the ends sink into the ground)
    let c = 0;
    while (c < NS) {
      if (!cols[c]) { c++; continue; }
      let a = c; while (cols[c]) c++;
      const b0 = Math.max(0, a - 6), b1 = Math.min(NS - 1, c + 6);
      for (let k0 = b0; k0 <= b1; k0 += 180) {
        const k1 = Math.min(b1, k0 + 180);
        verts += buildChunk(k0, k1, side, cols);
      }
    }
  }

  function buildChunk(k0, k1, side, cols) {
    const NC = k1 - k0 + 1;
    const pos = new Float32Array(NC * ROWS * 3), clr = new Float32Array(NC * ROWS * 3);
    const rk = new Float32Array(NC * ROWS), cn = new Float32Array(NC * ROWS), rd = new Float32Array(NC * ROWS);
    const pd = [], ph = [];
    for (let ci = 0; ci < NC; ci++) {
      const k = k0 + ci, sw = k * DSW;
      roadAt(sw, s);
      const ry = s.y - 0.3;
      // run weight: eased over the column neighbourhood so wall ends taper into the ground
      let w = 0; for (let j = -5; j <= 5; j++) { const q = cols[k + j]; w += q ? q.w : 0; } w = smooth(0.0, 1.0, w / 11);
      // terrain profile across the cut
      pd.length = 0; ph.length = 0;
      let dEnd = 0;
      for (let d = ROAD_HALF + 1.0; d < 34; d += PRO) {
        const h = shaped(s.x + s.rx * d * side, s.z + s.rz * d * side, d, ry, o);
        pd.push(d); ph.push(h);
        if (!dEnd && d > o.ditch + 1 && d > o.wallEnd + 1.6) dEnd = d;
        if (dEnd && d > dEnd) break;
      }
      // start just before the face begins to rise
      let i0 = 0; while (i0 < ph.length - 2 && (ph[i0 + 1] - ph[i0]) / PRO < 0.35) i0++;
      i0 = Math.max(0, i0 - Math.round(0.35 / PRO));
      // arc length
      const L = [0]; for (let i = i0 + 1; i < ph.length; i++) L.push(L[L.length - 1] + Math.hypot(pd[i] - pd[i - 1], ph[i] - ph[i - 1]));
      const tot = L[L.length - 1] || 1;
      let j = 0;
      for (let r = 0; r < ROWS; r++) {
        const u = r / (ROWS - 1);
        // more rows on the face than on the cap: ease the parameter
        const target = tot * u;
        while (j < L.length - 2 && L[j + 1] < target) j++;
        const f = Math.min(1, Math.max(0, (target - L[j]) / Math.max(1e-6, L[j + 1] - L[j])));
        const ia = i0 + j, ib = Math.min(ph.length - 1, ia + 1);
        const d = lerp(pd[ia], pd[ib], f), h = lerp(ph[ia], ph[ib], f);
        // profile normal (toward the road / sky)
        const ja = Math.max(i0, ia - 2), jb = Math.min(ph.length - 1, ia + 3);
        let tx = pd[jb] - pd[ja], ty = ph[jb] - ph[ja]; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
        const nx = -ty, ny = tx;                    // nx < 0 points toward the road
        const steepness = smooth(0.45, 0.85, -nx);  // 1 on the face, 0 on flats
        // ends of the strip (bottom lip, top of the cap) tuck under the ground
        const tuck = smooth(0.0, 0.07, u) * (1 - smooth(0.86, 1.0, u));
        const disp = Math.max(-0.45, face(sw, h, side, cc)) * steepness;
        const lift = (0.5 * steepness + 0.03) * w * tuck - 0.35 * (1 - w * tuck);
        const off = lift + disp * w * tuck;
        const dd = d + nx * off, hh = h + ny * off;
        const v = ci * ROWS + r;
        pos[v * 3] = s.x + s.rx * dd * side; pos[v * 3 + 1] = hh; pos[v * 3 + 2] = s.z + s.rz * dd * side;
        // cap blends to weathered rock with soil; face is bare rock
        const capMix = 1 - steepness;
        col.setRGB(lerp(cc[0], 0.52, capMix * 0.5), lerp(cc[1], 0.45, capMix * 0.5), lerp(cc[2], 0.34, capMix * 0.5), THREE.SRGBColorSpace);
        clr[v * 3] = col.r; clr[v * 3 + 1] = col.g; clr[v * 3 + 2] = col.b;
        rk[v] = lerp(0.7, 1.0, steepness); cn[v] = 0; rd[v] = Math.max(dd, ROAD_HALF + 2.5);
      }
    }
    const idx = [];
    for (let ci = 0; ci < NC - 1; ci++) for (let r = 0; r < ROWS - 1; r++) {
      const a = ci * ROWS + r, b = a + 1, c2 = a + ROWS, d2 = c2 + 1;
      if (side > 0) idx.push(a, c2, b, b, c2, d2); else idx.push(a, b, c2, b, d2, c2);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(clr, 3));
    geo.setAttribute('aRock', new THREE.BufferAttribute(rk, 1));
    geo.setAttribute('aCanopy', new THREE.BufferAttribute(cn, 1));
    geo.setAttribute('aRoadD', new THREE.BufferAttribute(rd, 1));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    // make sure normals face the road side (handedness of the road frame can flip)
    const nr = geo.attributes.normal, mid = Math.floor(NC / 2) * ROWS + Math.floor(ROWS * 0.4);
    roadAt((k0 + Math.floor(NC / 2)) * DSW, s);
    const toRoad = -(nr.getX(mid) * s.rx + nr.getZ(mid) * s.rz) * side;
    if (toRoad < 0) {
      for (let i = 0; i < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; }
      geo.setIndex(idx); geo.computeVertexNormals();
    }
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, material);
    mesh.castShadow = true; mesh.receiveShadow = true;
    group.add(mesh);
    return NC * ROWS;
  }
  group.userData.verts = verts;
  return group;
}
