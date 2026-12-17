import * as THREE from 'three';
import { mergeVertices, toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { mulberry32, n2, smooth } from './noise.js';
import { HALF, CELL, RES, H, D, ROCK, road, roadAt, shaped, heightAt, surfaceAt, distAt, ROAD_HALF, TOWN, townWeight } from './world.js';

const n3 = (x, y, z) => (n2(x, y) + n2(y + 31.7, z) + n2(z - 17.3, x)) / 3;

// Limestone rock generator: weathered Edwards limestone. A rounded base shape, a few broad fracture
// planes (bedding / joints) that leave flat-ish faces, then strong multi-scale weathering: pitting,
// solution grooves and chipped edges, so nothing reads as a clean cut block.
function makeRock(kind, seed, low) {
  const r = mulberry32(seed);
  const g = new THREE.IcosahedronGeometry(1, kind === 'pebble' ? (low ? 1 : 2) : (low ? 2 : 3));
  const p = g.attributes.position, v = new THREE.Vector3();
  const dims = { ledge: [1.8, 0.5, 1.15], block: [1.0, 0.7, 0.85], slab: [1.5, 0.3, 1.2], boulder: [1.0, 0.68, 0.9], pebble: [0.8, 0.5, 0.7] }[kind];
  // limestone breaks along a flat bedding plane on top and near-vertical joints on the sides
  const planes = [[new THREE.Vector3(0, 1, 0), 0.35 + r() * 0.3]];
  const np = kind === 'pebble' ? 2 : 4 + Math.floor(r() * 3);
  for (let k = 0; k < np; k++) {
    const az = r() * Math.PI * 2, el = (r() - 0.5) * 0.35;
    planes.push([new THREE.Vector3(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el)).normalize(), 0.6 + r() * 0.3]);
  }
  const layers = kind === 'ledge' ? 2 + Math.floor(r() * 2) : 1;
  const layerIn = Array.from({ length: layers }, () => 0.78 + r() * 0.22);
  const off = r() * 100, shade = [];
  for (let i = 0; i < p.count; i++) {
    v.set(p.getX(i), p.getY(i), p.getZ(i));
    // broad fracture faces (not perfectly flat: 85% clip)
    for (const [n, d] of planes) { const e = v.dot(n) - d; if (e > 0) v.addScaledVector(n, -e * 0.7); }
    if (layers > 1) { const t = Math.min(0.999, Math.max(0, (v.y + 1) / 2)), L = Math.floor(t * layers); const k = layerIn[L] + (1 - layerIn[L]) * 0.25 * Math.sin(t * layers * Math.PI); v.x *= k; v.z *= k; }
    // weathering: large lumps, solution pits (ridged), fine grit
    const nn = v.clone().normalize();
    const lump = 0.17 * n3(v.x * 1.4 + off, v.y * 1.4, v.z * 1.4);
    const pit = -0.11 * Math.pow(1 - Math.abs(n3(v.x * 4.2, v.y * 4.2 + off, v.z * 4.2)), 4);
    const grit = 0.035 * n3(v.x * 11 + off, v.y * 11, v.z * 11);
    v.addScaledVector(nn, lump + pit + grit);
    shade.push(THREE.MathUtils.clamp(0.82 + lump * 1.6 + pit * 4.5 + grit * 3, 0.42, 1.08));
    if (v.y < -0.35) v.y = -0.35 + (v.y + 0.35) * 0.3;   // flatter underside, sits in the soil
    v.set(v.x * dims[0], v.y * dims[1], v.z * dims[2]);
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.deleteAttribute('uv'); g.deleteAttribute('normal');
  // baked cavity shading as vertex colour: pits and seams darker, knobs lighter
  const cols = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) { const k = shade[i]; cols[i * 3] = k; cols[i * 3 + 1] = k * 0.99; cols[i * 3 + 2] = k * 0.95; }
  g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  const ng = mergeVertices(g, 1e-3); ng.computeVertexNormals();   // indexed + smooth: cheap per instance, the noise gives the breakup
  const cnt = ng.attributes.position.count;
  ng.setAttribute('aRock', new THREE.BufferAttribute(new Float32Array(cnt).fill(1), 1));
  ng.setAttribute('aCanopy', new THREE.BufferAttribute(new Float32Array(cnt), 1));
  ng.setAttribute('aRoadD', new THREE.BufferAttribute(new Float32Array(cnt).fill(999), 1));
  return ng;
}

export function buildRocks(LOW, farMat, nearMat) {
  const rnd = mulberry32(777);
  const kinds = [['ledge', 3], ['block', 3], ['slab', 2], ['boulder', 3], ['pebble', 3]];
  const geos = [];
  kinds.forEach(([k, n], ki) => { if (LOW) n = Math.max(1, Math.ceil(n / 2)); for (let i = 0; i < n; i++) geos.push({ kind: k, geo: makeRock(k, ki * 100 + i, LOW) }); });
  const byKind = (k) => geos.map((g, i) => (g.kind === k ? i : -1)).filter((i) => i >= 0);
  const items = geos.map(() => []);
  const add = (kind, x, y, z, s, yaw, tilt = 0) => {
    const ids = byKind(kind), gi = ids[Math.floor(rnd() * ids.length)];
    items[gi].push({ x, y, z, s, yaw, tilt });
  };

  // 1) Outcrops on the open hills: clusters where slopes are steep or noise says "rocky"
  let clusters = 0;
  for (let i = 0; i < 90000 && clusters < 1400; i++) {
    const x = (rnd() * 2 - 1) * (HALF - 40), z = (rnd() * 2 - 1) * (HALF - 40);
    const d = distAt(x, z); if (d < 9 || townWeight(x, z) > 0.6) continue;
    const h0 = heightAt(x, z), hx = heightAt(x + 4, z) - heightAt(x - 4, z), hz = heightAt(x, z + 4) - heightAt(x, z - 4);
    const slope = Math.hypot(hx, hz) / 8;
    const want = smooth(0.12, 0.45, slope) * 0.7 + smooth(0.45, 0.8, n2(x / 180, z / 180) * 0.5 + 0.5) * 0.55;
    if (rnd() > want * 0.3) continue;
    clusters++;
    const n = 3 + Math.floor(rnd() * 10), aspect = Math.atan2(hz, hx);
    for (let k = 0; k < n; k++) {
      // spread along the contour so they read as an exposed ledge band
      const along = (rnd() - 0.5) * 22, across = (rnd() - 0.5) * 5;
      const px = x + Math.cos(aspect + Math.PI / 2) * along + Math.cos(aspect) * across;
      const pz = z + Math.sin(aspect + Math.PI / 2) * along + Math.sin(aspect) * across;
      if (distAt(px, pz) < 9 + 1.6 * 2.6 * 1.9) continue; // whole cluster stays well off the road
      const s = 0.4 + rnd() * rnd() * 2.0;
      const kind = slope > 0.3 ? (rnd() < 0.6 ? 'ledge' : 'block') : (rnd() < 0.45 ? 'slab' : rnd() < 0.6 ? 'boulder' : 'block');
      add(kind, px, surfaceAt(px, pz) - s * 0.5, pz, s, aspect + (rnd() - 0.5) * 0.6, (rnd() - 0.5) * 0.15);
    }
  }

  // 2) Talus: fallen angular blocks at the foot of road-cut faces
  const s = {}, o = {};
  for (let d = 0; d < (TOWN.on ? 0 : road.len); d += 1.1) {
    roadAt(d, s);
    for (const side of [-1, 1]) {
      const probe = ROAD_HALF + 3.0;
      shaped(s.x + s.rx * probe * side, s.z + s.rz * probe * side, probe, s.y - 0.3, o);
      if (o.steep < 0.5 || rnd() < 0.55) continue;
      const sc = 0.12 + rnd() * rnd() * 0.45;
      const off = o.ditch + 0.1 + rnd() * 0.5;
      const x = s.x + s.rx * off * side, z = s.z + s.rz * off * side;
      add('block', x, shaped(x, z, off, s.y - 0.3, o) - sc * 0.25, z, sc, rnd() * 6.28, (rnd() - 0.5) * 0.5);
    }
  }

  // 3) Rubble and loose stones near the road
  for (let d = 0; d < (TOWN.on ? 0 : road.len); d += 0.7) {
    roadAt(d, s);
    for (const side of [-1, 1]) {
      if (rnd() > 0.55) continue;
      const off = ROAD_HALF + 1.0 + rnd() * rnd() * 14;
      const x = s.x + s.rx * off * side, z = s.z + s.rz * off * side;
      const h = shaped(x, z, off, s.y - 0.3, o);
      const rubble = o.cut > 1.5 ? 1 : 0.35;
      if (rnd() > rubble) continue;
      add('pebble', x, h - 0.05, z, 0.08 + rnd() * rnd() * 0.55, rnd() * 6.28, (rnd() - 0.5) * 0.5);
    }
  }

  // build instanced meshes, tiled for culling
  const group = new THREE.Group();
  const TILE = LOW ? 300 : 600, m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), c = new THREE.Color();
  let total = 0;
  geos.forEach((g, gi) => {
    const tiles = new Map();
    for (const it of items[gi]) {
      const key = Math.floor((it.x + HALF) / TILE) + '|' + Math.floor((it.z + HALF) / TILE);
      if (!tiles.has(key)) tiles.set(key, []);
      tiles.get(key).push(it);
    }
    for (const arr of tiles.values()) {
      const im = new THREE.InstancedMesh(g.geo, g.kind === 'pebble' ? nearMat : farMat, arr.length);
      arr.forEach((it, k) => {
        e.set(it.tilt, it.yaw, it.tilt * 0.7); q.setFromEuler(e);
        const j = 0.85 + rnd() * 0.3;
        m4.compose(new THREE.Vector3(it.x, it.y, it.z), q, new THREE.Vector3(it.s * j, it.s * (0.8 + rnd() * 0.4), it.s / j));
        im.setMatrixAt(k, m4);
        const b = 0.4 + rnd() * 0.2; im.setColorAt(k, c.setRGB(b, b * (0.97 + rnd() * 0.03), b * (0.92 + rnd() * 0.06)));
      });
      im.castShadow = g.kind !== 'pebble'; im.receiveShadow = true; im.computeBoundingSphere();
      im.userData.cull = (g.kind === 'pebble' ? (LOW ? 60 : 90) : (LOW ? 380 : 600)) + 10;   // matches the shader fade-out
      group.add(im); total += arr.length;
    }
  });
  group.userData.count = total;
  return group;
}
