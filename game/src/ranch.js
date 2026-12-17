import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { clone as skClone } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { mulberry32, n2, smooth } from './noise.js';
import { road, roadAt, shaped, surfaceAt, heightAt, distAt, groveDensity, ROAD_HALF, HALF, ROCK, RES, CELL } from './world.js';
import { loadGLB } from './carmodel.js';
import { attachAtmosphere } from './atmosphere.js';

// Ranch life and road furniture: gates with cattle guards and caliche driveways, mailboxes, windmills and
// stock tanks, barns and limestone ranch houses, raised pavement markers, curve/speed/mile signs, cattle, deer.

const surf = (s, off) => shaped(s.x + s.rx * off, s.z + s.rz * off, Math.abs(off), s.y - 0.3);
const FENCE = 17;

// ---------- plan: where the gates and homesteads are (needed before the fence is built) ----------
export function planRanches() {
  const r = mulberry32(2024), s = {}, gates = [];
  for (let d = 150; d < road.len - 100; d += 420 + r() * 520) {
    for (let tries = 0; tries < 6; tries++) {
      const dd = d + tries * 37, side = r() < 0.5 ? -1 : 1;
      roadAt(dd, s);
      const yF = surf(s, FENCE * side), yR = s.y;
      if (Math.abs(yF - yR) > 1.6 || Math.abs(surf(s, (FENCE + 25) * side) - yF) > 4) continue;
      gates.push({ s: dd, side, home: r() < 0.55, arch: r() < 0.3, seed: Math.floor(r() * 1e6) });
      break;
    }
  }
  return gates;
}

// ---------- small helpers ----------
const M = {
  galv: new THREE.MeshStandardMaterial({ color: 0xa3a8ab, metalness: 0.65, roughness: 0.42 }),
  galvDark: new THREE.MeshStandardMaterial({ color: 0x7e8386, metalness: 0.6, roughness: 0.55 }),
  pipeWhite: new THREE.MeshStandardMaterial({ color: 0xdedbd2, roughness: 0.55, metalness: 0.2 }),
  pipeGreen: new THREE.MeshStandardMaterial({ color: 0x3f5a3c, roughness: 0.6, metalness: 0.2 }),
  rust: new THREE.MeshStandardMaterial({ color: 0x6b4630, roughness: 0.8, metalness: 0.3 }),
  wood: new THREE.MeshStandardMaterial({ color: 0x6d5a46, roughness: 0.95 }),
  dark: new THREE.MeshStandardMaterial({ color: 0x1a1918, roughness: 0.9 }),
  water: new THREE.MeshStandardMaterial({ color: 0x2d3a36, roughness: 0.08, metalness: 0.1 }),
  yellow: new THREE.MeshStandardMaterial({ color: 0xf0b800, roughness: 0.4, emissive: 0x000000 }),
};
function canvasTex(w, h, draw, srgb = true) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c); if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}
const corrugated = (base, stripe) => canvasTex(256, 64, (g, w, h) => {
  g.fillStyle = base; g.fillRect(0, 0, w, h);
  for (let x = 0; x < w; x += 8) { const gr = g.createLinearGradient(x, 0, x + 8, 0); gr.addColorStop(0, stripe); gr.addColorStop(0.5, base); gr.addColorStop(1, stripe); g.fillStyle = gr; g.fillRect(x, 0, 8, h); }
  for (let i = 0; i < 40; i++) { g.fillStyle = `rgba(90,60,40,${Math.random() * 0.12})`; g.fillRect(Math.random() * w, Math.random() * h, 3 + Math.random() * 20, 2 + Math.random() * 30); }
});
function pipe(a, b, r, mat) {
  const d = new THREE.Vector3().subVectors(b, a), L = d.length();
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, L, 6), mat);
  m.position.copy(a).addScaledVector(d, 0.5);
  m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
  m.castShadow = true; m.receiveShadow = true;
  return m;
}
function box(w, h, d, mat, x = 0, y = 0, z = 0) { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; return m; }

// caliche two-track driveway following the ground
function driveway(points, width, groundMat) {
  const pos = [], col = [], rk = [], cn = [], rd = [], idx = [];
  const c = new THREE.Color();
  for (let i = 0; i < points.length; i++) {
    const p = points[i], q = points[Math.min(i + 1, points.length - 1)], o = points[Math.max(i - 1, 0)];
    const t = new THREE.Vector2(q.x - o.x, q.z - o.z).normalize(), n = new THREE.Vector2(-t.y, t.x);
    for (let k = 0; k <= 4; k++) {
      const u = k / 4 - 0.5, x = p.x + n.x * u * width, z = p.y !== undefined ? p.z + n.y * u * width : 0;
      const y = surfaceAt(x, z) + 0.04;
      pos.push(x, y, z);
      // two-track: worn caliche ruts, grassy crown and edges
      const rut = Math.abs(Math.abs(u) - 0.22) < 0.12;
      c.setRGB(rut ? 0.74 : 0.6, rut ? 0.68 : 0.55, rut ? 0.56 : 0.4, THREE.SRGBColorSpace);
      col.push(c.r, c.g, c.b); rk.push(0); cn.push(0); rd.push(rut ? 0 : 5.0);
    }
  }
  for (let i = 0; i < points.length - 1; i++) for (let k = 0; k < 4; k++) { const a = i * 5 + k, b = a + 1, c2 = a + 5, d = c2 + 1; idx.push(a, c2, b, b, c2, d); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aRock', new THREE.Float32BufferAttribute(rk, 1));
  g.setAttribute('aCanopy', new THREE.Float32BufferAttribute(cn, 1));
  g.setAttribute('aRoadD', new THREE.Float32BufferAttribute(rd, 1));
  g.setIndex(idx); g.computeVertexNormals();
  // make sure normals point up
  if (g.attributes.normal.getY(0) < 0) { for (let i = 0; i < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; } g.setIndex(idx); g.computeVertexNormals(); }
  const m = new THREE.Mesh(g, groundMat); m.receiveShadow = true;
  return m;
}

function windmill(r) {
  const g = new THREE.Group(), H = 9 + r() * 3, B = 1.3, T = 0.28;
  const legs = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  const at = (k, h) => { const f = h / H, w = B + (T - B) * f; return new THREE.Vector3(legs[k][0] * w, h, legs[k][1] * w); };
  for (let k = 0; k < 4; k++) g.add(pipe(at(k, 0), at(k, H), 0.05, M.galv));
  for (let h = 0; h < H - 1; h += 2.2) for (let k = 0; k < 4; k++) { g.add(pipe(at(k, h), at((k + 1) % 4, h + 2.2), 0.018, M.galv)); g.add(pipe(at(k, h + 2.2), at((k + 1) % 4, h), 0.018, M.galv)); }
  const head = new THREE.Group(); head.position.y = H + 0.3; g.add(head);
  head.add(box(0.5, 0.35, 0.35, M.galvDark));
  const tail = box(0.05, 0.9, 1.6, M.galv, 0, 0.1, -1.6); head.add(tail);
  head.add(pipe(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1.2), 0.03, M.galv));
  const fan = new THREE.Group(); fan.position.set(0, 0, 0.35); head.add(fan);
  const blades = [];
  for (let i = 0; i < 18; i++) {
    const b = new THREE.BoxGeometry(0.22, 1.05, 0.015); b.translate(0, 0.85, 0); b.rotateY(0.35); b.rotateZ(i / 18 * Math.PI * 2);
    blades.push(b);
  }
  const fm = new THREE.Mesh(mergeGeometries(blades), M.galv); fm.castShadow = true; fan.add(fm);
  fan.add(new THREE.Mesh(new THREE.TorusGeometry(1.0, 0.02, 4, 24), M.galv));
  fan.add(new THREE.Mesh(new THREE.TorusGeometry(1.75, 0.02, 4, 32), M.galv));
  g.userData.fan = fan; g.userData.head = head;
  return g;
}
function stockTank(r) {
  const g = new THREE.Group(), R = 1.8 + r() * 1.4;
  const wall = new THREE.Mesh(new THREE.CylinderGeometry(R, R, 1.1, 36, 1, true), new THREE.MeshStandardMaterial({ map: corrugated('#9da2a4', '#6f7375'), metalness: 0.55, roughness: 0.5, side: THREE.DoubleSide }));
  wall.position.y = 0.55; wall.castShadow = wall.receiveShadow = true; g.add(wall);
  const w = new THREE.Mesh(new THREE.CircleGeometry(R - 0.02, 36), M.water); w.rotation.x = -Math.PI / 2; w.position.y = 0.85; g.add(w);
  g.add(pipe(new THREE.Vector3(R - 0.2, 1.3, 0), new THREE.Vector3(R + 1.4, 1.3, 0), 0.04, M.galv));
  return g;
}
function barn(r) {
  const g = new THREE.Group(), W = 10 + r() * 4, L = 14 + r() * 8, H = 4.2 + r() * 1.2, P = 1.6;
  const wallCol = r() < 0.5 ? ['#8d8f8c', '#6f716e'] : ['#7d3a26', '#5e2b1c'];
  const wm = new THREE.MeshStandardMaterial({ map: corrugated(wallCol[0], wallCol[1]), metalness: 0.4, roughness: 0.6 });
  wm.map.wrapS = THREE.RepeatWrapping; wm.map.repeat.set(4, 1);
  g.add(box(W, H, L, wm, 0, H / 2, 0));
  const rm = new THREE.MeshStandardMaterial({ map: corrugated('#b2b6b8', '#8a8e90'), metalness: 0.6, roughness: 0.38, side: THREE.DoubleSide });
  rm.map.wrapS = THREE.RepeatWrapping; rm.map.repeat.set(6, 1);
  const half = Math.hypot(W / 2 + 0.3, P);
  for (const sd of [-1, 1]) {
    const roof = new THREE.Mesh(new THREE.PlaneGeometry(half, L + 0.6), rm);
    roof.rotation.order = 'ZXY'; roof.rotation.x = -Math.PI / 2; roof.rotation.y = sd * Math.atan2(P, W / 2 + 0.3);
    roof.position.set(sd * (W / 4 + 0.075), H + P / 2, 0); roof.castShadow = roof.receiveShadow = true; g.add(roof);
  }
  // gable ends
  const tri = new THREE.Shape(); tri.moveTo(-W / 2, 0); tri.lineTo(W / 2, 0); tri.lineTo(0, P); tri.closePath();
  for (const sd of [-1, 1]) { const ge = new THREE.Mesh(new THREE.ShapeGeometry(tri), wm); ge.position.set(0, H, sd * L / 2); if (sd < 0) ge.rotation.y = Math.PI; g.add(ge); }
  g.add(box(W * 0.45, H * 0.8, 0.05, M.dark, 0, H * 0.4, L / 2 + 0.03));
  return g;
}
function house(r) {
  // Hill Country limestone ranch house with a standing-seam metal roof and a front porch
  const g = new THREE.Group(), W = 8 + r() * 3, L = 13 + r() * 6, H = 3.0;
  const stone = canvasTex(256, 128, (c, w, h) => {
    c.fillStyle = '#c9bda5'; c.fillRect(0, 0, w, h);
    for (let y = 0; y < h; y += 12) for (let x = -(y % 24); x < w; x += 18 + Math.random() * 20) {
      const v = 180 + Math.random() * 50; c.fillStyle = `rgb(${v},${v * 0.94 | 0},${v * 0.82 | 0})`; c.fillRect(x + 1, y + 1, 16 + Math.random() * 14, 10);
    }
  });
  stone.wrapS = stone.wrapT = THREE.RepeatWrapping; stone.repeat.set(3, 1);
  const sm = new THREE.MeshStandardMaterial({ map: stone, roughness: 0.92 });
  g.add(box(W, H, L, sm, 0, H / 2, 0));
  const roofCol = r() < 0.5 ? 0x9da3a6 : 0x4f6b55;
  const rm = new THREE.MeshStandardMaterial({ color: roofCol, metalness: 0.55, roughness: 0.4 });
  const roof = new THREE.Mesh(new THREE.ConeGeometry(Math.hypot(W, L) * 0.56, 1.8, 4, 1), rm);
  roof.rotation.y = Math.PI / 4; roof.scale.set(W / Math.hypot(W, L) * 1.45, 1, L / Math.hypot(W, L) * 1.45); roof.position.y = H + 0.9; roof.castShadow = true; g.add(roof);
  // porch
  g.add(box(2.4, 0.08, L * 0.7, rm, W / 2 + 1.2, H - 0.1, 0));
  for (let i = -1; i <= 1; i++) g.add(box(0.12, H - 0.1, 0.12, M.wood, W / 2 + 2.2, (H - 0.1) / 2, i * L * 0.3));
  // windows
  for (const zz of [-L * 0.3, 0, L * 0.3]) g.add(box(0.05, 1.1, 1.0, M.dark, W / 2 + 0.03, 1.6, zz));
  return g;
}
function gateSet(r, side) {
  // two heavy pipe posts, a five-bar pipe gate swung open, and a cattle guard across the drive
  const g = new THREE.Group(), Wd = 4.2, mat = r() < 0.5 ? M.pipeWhite : M.pipeGreen;
  for (const zz of [-Wd / 2 - 0.2, Wd / 2 + 0.2]) g.add(pipe(new THREE.Vector3(0, -0.3, zz), new THREE.Vector3(0, 1.5, zz), 0.075, mat));
  const gate = new THREE.Group();
  for (let i = 0; i < 5; i++) gate.add(pipe(new THREE.Vector3(0, 0.25 + i * 0.27, 0), new THREE.Vector3(0, 0.25 + i * 0.27, Wd * 0.95), 0.025, mat));
  gate.add(pipe(new THREE.Vector3(0, 0.2, Wd * 0.95), new THREE.Vector3(0, 1.4, Wd * 0.95), 0.03, mat));
  gate.position.set(0, 0, Wd / 2 + 0.2); gate.rotation.y = side * 1.6 + 0.15; g.add(gate);
  // cattle guard: pipes across a dark pit
  g.add(box(2.6, 0.05, Wd, M.dark, 0, -0.06, 0));
  for (let i = -5; i <= 5; i++) g.add(pipe(new THREE.Vector3(i * 0.22, 0.02, -Wd / 2), new THREE.Vector3(i * 0.22, 0.02, Wd / 2), 0.04, M.rust));
  return g;
}
function mailbox(r) {
  const g = new THREE.Group();
  g.add(box(0.1, 1.05, 0.1, M.wood, 0, 0.52, 0));
  const mb = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.48, 12, 1, false, 0, Math.PI), r() < 0.6 ? M.galv : M.dark);
  mb.rotation.z = Math.PI / 2; mb.rotation.y = Math.PI / 2; mb.position.y = 1.12; mb.castShadow = true; g.add(mb);
  g.add(box(0.24, 0.12, 0.48, mb.material, 0, 1.06, 0));
  g.add(box(0.02, 0.14, 0.05, new THREE.MeshStandardMaterial({ color: 0xb02020, roughness: 0.6 }), 0.13, 1.2, 0.12));
  return g;
}
function archSign(r, name) {
  const g = new THREE.Group();
  for (const zz of [-3.4, 3.4]) g.add(pipe(new THREE.Vector3(0, -0.3, zz), new THREE.Vector3(0, 4.6, zz), 0.1, M.rust));
  g.add(pipe(new THREE.Vector3(0, 4.3, -3.6), new THREE.Vector3(0, 4.3, 3.6), 0.08, M.rust));
  const t = canvasTex(512, 96, (c, w, h) => { c.clearRect(0, 0, w, h); c.fillStyle = '#2a1d16'; c.font = 'bold 64px Georgia'; c.textAlign = 'center'; c.fillText(name, w / 2, 70); });
  const s = new THREE.Mesh(new THREE.PlaneGeometry(5, 0.95), new THREE.MeshStandardMaterial({ map: t, transparent: true, alphaTest: 0.4, side: THREE.DoubleSide, metalness: 0.4, roughness: 0.7 }));
  s.position.set(0, 3.7, 0); s.rotation.y = Math.PI / 2; s.castShadow = true; g.add(s);
  return g;
}
const RANCH_NAMES = ['LAZY J RANCH', 'CEDAR HOLLOW', 'RIO BLANCO', 'DOUBLE K', 'BAR 7 RANCH', 'LIVE OAK', 'PEDERNALES', 'SPRING CREEK', 'HONEY HILL', 'CIRCLE T'];

// ---------- signs ----------
function diamond(arrowDir) {
  return canvasTex(256, 256, (g, w, h) => {
    g.save(); g.translate(w / 2, h / 2); g.rotate(Math.PI / 4);
    g.fillStyle = '#f2b900'; g.fillRect(-86, -86, 172, 172); g.strokeStyle = '#111'; g.lineWidth = 8; g.strokeRect(-78, -78, 156, 156); g.restore();
    g.strokeStyle = '#111'; g.lineWidth = 20; g.lineCap = 'round';
    g.beginPath(); g.moveTo(128, 196); g.lineTo(128, 128); g.quadraticCurveTo(128, 86, 128 + arrowDir * 40, 82); g.stroke();
    g.fillStyle = '#111'; g.beginPath(); g.moveTo(128 + arrowDir * 78, 82); g.lineTo(128 + arrowDir * 36, 52); g.lineTo(128 + arrowDir * 36, 112); g.fill();
  });
}
function plaque(text) {
  return canvasTex(256, 200, (g, w, h) => {
    g.fillStyle = '#f2b900'; g.fillRect(0, 0, w, h); g.strokeStyle = '#111'; g.lineWidth = 8; g.strokeRect(10, 10, w - 20, h - 20);
    g.fillStyle = '#111'; g.font = 'bold 90px Arial'; g.textAlign = 'center'; g.fillText(text, w / 2, 105); g.font = 'bold 56px Arial'; g.fillText('MPH', w / 2, 170);
  });
}
function speedLimit(v) {
  return canvasTex(256, 330, (g, w, h) => {
    g.fillStyle = '#f4f3ee'; g.fillRect(0, 0, w, h); g.strokeStyle = '#111'; g.lineWidth = 10; g.strokeRect(14, 14, w - 28, h - 28);
    g.fillStyle = '#111'; g.textAlign = 'center'; g.font = 'bold 52px Arial'; g.fillText('SPEED', w / 2, 82); g.fillText('LIMIT', w / 2, 140); g.font = 'bold 140px Arial'; g.fillText(String(v), w / 2, 280);
  });
}
function mileMarker(n) {
  return canvasTex(96, 256, (g, w, h) => {
    g.fillStyle = '#0d6b3c'; g.fillRect(0, 0, w, h); g.strokeStyle = '#eee'; g.lineWidth = 5; g.strokeRect(6, 6, w - 12, h - 12);
    g.fillStyle = '#eee'; g.textAlign = 'center'; g.font = 'bold 30px Arial'; g.fillText('MILE', w / 2, 70); g.font = 'bold 80px Arial'; g.fillText(String(n), w / 2, 175);
  });
}
function postSign(tex, w, h, height = 2.1, plaqueTex = null) {
  const g = new THREE.Group();
  const face = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.45, transparent: true, alphaTest: 0.5 }));
  face.position.y = height + h / 2; face.castShadow = true; g.add(face);
  const back = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshStandardMaterial({ color: 0x8c8c8c, metalness: 0.6, roughness: 0.5, transparent: true, alphaMap: tex, alphaTest: 0.5 }));
  back.rotation.y = Math.PI; back.position.copy(face.position); back.position.z -= 0.01; g.add(back);
  if (plaqueTex) { const p = new THREE.Mesh(new THREE.PlaneGeometry(w * 0.62, w * 0.48), new THREE.MeshStandardMaterial({ map: plaqueTex, roughness: 0.45 })); p.position.y = height - w * 0.3; g.add(p); }
  const top = height + h;
  const post = new THREE.Mesh(new THREE.BoxGeometry(0.07, top, 0.07), new THREE.MeshStandardMaterial({ color: 0x9a9a9a, metalness: 0.6, roughness: 0.5 }));
  post.position.set(0, top / 2, -0.05); post.castShadow = true; g.add(post);
  return g;
}

// ---------- build everything static ----------
export function buildRanch(gates, groundMat) {
  const group = new THREE.Group(), s = {}, r = mulberry32(99), anim = [];
  const place = (obj, x, z, yaw, y) => { obj.position.set(x, y ?? surfaceAt(x, z), z); obj.rotation.y = yaw; group.add(obj); return obj; };
  const homes = [];
  for (const gt of gates) {
    const rr = mulberry32(gt.seed);
    roadAt(gt.s, s);
    const sx = s.rx * gt.side, sz = s.rz * gt.side;              // outward unit (away from road)
    const yawOut = Math.atan2(sx, sz);
    const P = (off, along = 0) => ({ x: s.x + sx * off + s.tx * along, z: s.z + sz * off + s.tz * along });
    // gate + cattle guard on the fence line
    const gp = P(FENCE);
    place(gateSet(rr, gt.side), gp.x, gp.z, yawOut + Math.PI / 2);
    if (gt.arch) place(archSign(rr, RANCH_NAMES[gt.seed % RANCH_NAMES.length]), gp.x + sx * 0.6, gp.z + sz * 0.6, yawOut + Math.PI / 2);
    // mailbox at the road edge
    const mp = P(ROAD_HALF + 0.9, 4);
    place(mailbox(rr), mp.x, mp.z, yawOut + Math.PI);
    // driveway out to the homestead (or just into the pasture)
    const end = gt.home ? 70 + rr() * 110 : 35 + rr() * 30;
    const bend = (rr() - 0.5) * 40;
    const pts = [];
    for (let t = ROAD_HALF + 0.2; t <= end; t += 2.5) { const f = Math.max(0, (t - FENCE) / (end - FENCE)); const p = P(t, bend * f * f); pts.push(new THREE.Vector3(p.x, 0, p.z)); }
    group.add(driveway(pts, 4.0, groundMat));
    if (gt.home) {
      const last = pts[pts.length - 1];
      const hx = last.x + sx * 14, hz = last.z + sz * 14;
      const h = rr() < 0.6 ? house(rr) : barn(rr);
      place(h, hx, hz, yawOut + (rr() - 0.5) * 0.4, surfaceAt(hx, hz) - 0.15);
      const bx = hx + s.tx * (18 + rr() * 8), bz = hz + s.tz * (18 + rr() * 8);
      if (rr() < 0.7) place(barn(rr), bx, bz, yawOut + Math.PI / 2 + (rr() - 0.5) * 0.3, surfaceAt(bx, bz) - 0.15);
      homes.push({ x: hx, z: hz });
    }
  }
  // windmills with stock tanks out in the pastures
  let wm = 0;
  for (let i = 0; i < 4000 && wm < 14; i++) {
    const d = r() * road.len, side = r() < 0.5 ? -1 : 1, off = 45 + r() * 170;
    roadAt(d, s);
    const x = s.x + s.rx * off * side, z = s.z + s.rz * off * side;
    if (groveDensity(x, z) > 0.25) continue;
    const sl = Math.hypot(heightAt(x + 4, z) - heightAt(x - 4, z), heightAt(x, z + 4) - heightAt(x, z - 4)) / 8;
    if (sl > 0.08) continue;
    const w = windmill(r); place(w, x, z, 0, surfaceAt(x, z) - 0.2);
    w.userData.head.rotation.y = 2.3;   // all face the prevailing south wind
    anim.push(w.userData.fan);
    const tx = x + 4.5, tz = z + 2;
    place(stockTank(r), tx, tz, r() * 6, surfaceAt(tx, tz) - 0.25);
    wm++;
  }
  // raised pavement markers along the centre line (yellow, two-way)
  const dots = [];
  for (let d = 0; d < road.len; d += 12.2) { roadAt(d, s); dots.push([s.x, s.y + 0.06, s.z, Math.atan2(s.tx, s.tz)]); }
  const dg = new THREE.BoxGeometry(0.1, 0.022, 0.1);
  const dotMat = new THREE.MeshStandardMaterial({ color: 0xe8b000, roughness: 0.35, emissive: 0xffb000, emissiveIntensity: 0 });
  const dm = new THREE.InstancedMesh(dg, dotMat, dots.length);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  dots.forEach((p, i) => { q.setFromAxisAngle(up, p[3]); m4.compose(new THREE.Vector3(p[0], p[1], p[2]), q, new THREE.Vector3(1, 1, 1)); dm.setMatrixAt(i, m4); });
  dm.receiveShadow = true; group.add(dm);
  // curve warnings: before every tight bend, for both directions of travel
  const head = (d) => { roadAt(d, s); return Math.atan2(s.tz, s.tx); };
  const wrapA = (a) => Math.atan2(Math.sin(a), Math.cos(a));
  let lastSign = -1e9;
  for (let d = 0; d < road.len; d += 10) {
    const turn = wrapA(head(d + 140) - head(d));
    if (Math.abs(turn) < 0.55 || d - lastSign < 260) continue;
    lastSign = d;
    const adv = Math.abs(turn) > 1.0 ? 35 : 45;
    for (const dir of [1, -1]) {
      const at = dir > 0 ? d - 110 : d + 250;
      roadAt(at, s);
      const sideOff = (ROAD_HALF + 1.4) * dir;
      const x = s.x + s.rx * sideOff, z = s.z + s.rz * sideOff;
      const arrow = (turn > 0 ? -1 : 1) * dir;      // arrow drawn in driver's view
      const sg = postSign(diamond(arrow), 0.9, 0.9, 1.6, plaque(adv));
      place(sg, x, z, Math.atan2(-s.tx * dir, -s.tz * dir), surf(s, sideOff));
    }
  }
  // speed limits and mile markers
  for (let d = 900, i = 0; d < road.len; d += 2100, i++) { roadAt(d, s); const off = ROAD_HALF + 1.4; place(postSign(speedLimit(i % 2 ? 55 : 60), 0.75, 0.97, 1.9), s.x + s.rx * off, s.z + s.rz * off, Math.atan2(-s.tx, -s.tz), surf(s, off)); }
  for (let d = 400, i = 3; d < road.len; d += 1609.34, i++) { roadAt(d, s); const off = ROAD_HALF + 1.1; place(postSign(mileMarker(i), 0.3, 0.8, 0.6), s.x + s.rx * off, s.z + s.rz * off, Math.atan2(-s.tx, -s.tz), surf(s, off)); }
  // merge everything static by material: hundreds of pipes/boards become a handful of draw calls
  {
    const keep = new Set(); for (const f of anim) f.traverse((o) => keep.add(o));
    group.updateMatrixWorld(true);
    const buckets = new Map(), dead = [];
    group.traverse((o) => {
      if (!o.isMesh || o.isInstancedMesh || keep.has(o) || Array.isArray(o.material)) return;
      const g = (o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone());
      g.applyMatrix4(o.matrixWorld);
      const key = o.material.uuid + '|' + Object.keys(g.attributes).sort().join(',');
      if (!buckets.has(key)) buckets.set(key, { mat: o.material, geos: [], shadow: false });
      const b = buckets.get(key); b.geos.push(g); b.shadow = b.shadow || o.castShadow; dead.push(o);
    });
    for (const o of dead) o.parent.remove(o);
    for (const b of buckets.values()) {
      const mg = mergeGeometries(b.geos, false); if (!mg) continue;
      mg.computeBoundingSphere();
      const m = new THREE.Mesh(mg, b.mat); m.castShadow = b.shadow; m.receiveShadow = true; group.add(m);
    }
  }
  return {
    group, homes, dotMat,
    update(dt, wind) { for (const f of anim) f.rotation.z -= dt * (1.2 + wind * 4); },
  };
}

// ---------- animals ----------
export async function buildAnimals(scene, gates, LOW = false) {
  const r = mulberry32(31337), group = new THREE.Group(); scene.add(group);
  const okPasture = (x, z) => {
    if (Math.abs(x) > HALF - 50 || Math.abs(z) > HALF - 50) return false;
    const d = distAt(x, z); if (d < FENCE + 4 || d > 320) return false;
    if (groveDensity(x, z) > 0.2) return false;
    const sl = Math.hypot(heightAt(x + 3, z) - heightAt(x - 3, z), heightAt(x, z + 3) - heightAt(x, z - 3)) / 6;
    return sl < 0.14;
  };
  // cattle: herds grazing in open pasture, instanced per herd so whole herds cull
  const cowG = await loadGLB('cow');
  const cowRoot = cowG.scene; cowRoot.updateMatrixWorld(true);
  const bb = new THREE.Box3().setFromObject(cowRoot), sz = bb.getSize(new THREE.Vector3());
  const long = Math.max(sz.x, sz.z), sc = 2.3 / long, alongX = sz.x > sz.z;
  const parts = [];
  // meshopt-quantized attributes are normalized ints: convert to float before baking transforms in
  const deq = (geo) => {
    const g = new THREE.BufferGeometry();
    for (const [name, a] of Object.entries(geo.attributes)) {
      const n = a.itemSize, arr = new Float32Array(a.count * n);
      for (let i = 0; i < a.count; i++) for (let k = 0; k < n; k++) arr[i * n + k] = a.getComponent(i, k);
      g.setAttribute(name, new THREE.BufferAttribute(arr, n));
    }
    if (geo.index) g.setIndex(geo.index.clone());
    return g;
  };
  cowRoot.traverse((o) => { if (o.isMesh) { const g = deq(o.geometry); g.applyMatrix4(o.matrixWorld); parts.push({ g, m: o.material }); } });
  // normalise: centred, feet on the ground, nose along +x
  const fix = new THREE.Matrix4().makeTranslation(-(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2);
  const rot = new THREE.Matrix4().makeRotationY(alongX ? 0 : Math.PI / 2), scl = new THREE.Matrix4().makeScale(sc, sc, sc);
  for (const p of parts) p.g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(scl, new THREE.Matrix4().multiplyMatrices(rot, fix)));
  const coats = [0x2a2420, 0x6b3f25, 0x8a5a3a, 0x1c1a19, 0xb9a487];
  let herds = 0, firstHerd = null; const herdGroups = [];
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), c = new THREE.Color();
  for (let i = 0; i < 3000 && herds < (LOW ? 10 : 26); i++) {
    const x = (r() * 2 - 1) * (HALF - 200), z = (r() * 2 - 1) * (HALF - 200);
    if (!okPasture(x, z)) continue;
    const n = 4 + Math.floor(r() * 9), pos = [];
    const facing = r() * 6.28;
    for (let k = 0; k < n * 3 && pos.length < n; k++) {
      const px = x + (r() - 0.5) * 40, pz = z + (r() - 0.5) * 40;
      if (!okPasture(px, pz) || pos.some((p) => Math.hypot(p[0] - px, p[2] - pz) < 3)) continue;
      pos.push([px, surfaceAt(px, pz), pz, facing + (r() - 0.5) * 2.2, 0.88 + r() * 0.22, coats[Math.floor(r() * coats.length)]]);
    }
    if (pos.length < 3) continue;
    const herdGroup = new THREE.Group(); herdGroup.userData.c = new THREE.Vector3(x, surfaceAt(x, z), z); group.add(herdGroup); herdGroups.push(herdGroup);
    if (!firstHerd) firstHerd = new THREE.Vector3(pos[0][0], pos[0][1], pos[0][2]);
    for (const p of parts) {
      const im = new THREE.InstancedMesh(p.g, p.m, pos.length);
      pos.forEach((a, k) => { q.setFromAxisAngle(up, a[3]); m4.compose(new THREE.Vector3(a[0], a[1] - 0.04, a[2]), q, new THREE.Vector3(a[4], a[4], a[4])); im.setMatrixAt(k, m4); im.setColorAt(k, c.set(a[5]).lerp(new THREE.Color(1, 1, 1), 0.25)); });
      im.castShadow = true; im.receiveShadow = true; im.computeBoundingSphere();
      herdGroup.add(im);
    }
    herds++;
  }
  // white-tailed deer: small groups at woodland edges, animated and wandering slowly
  const deerG = await loadGLB('deer');
  const clip = deerG.animations[0];
  const dbb = new THREE.Box3().setFromObject(deerG.scene), dsz = dbb.getSize(new THREE.Vector3());
  const dsc = 1.55 / Math.max(dsz.x, dsz.z), dAlongX = dsz.x > dsz.z;
  const deer = [];
  let groups = 0;
  for (let i = 0; i < 5000 && groups < (LOW ? 6 : 16); i++) {
    const x = (r() * 2 - 1) * (HALF - 200), z = (r() * 2 - 1) * (HALF - 200);
    const d = distAt(x, z); if (d < FENCE + 6 || d > 220) continue;
    const g = groveDensity(x, z); if (g < 0.2 || g > 0.6) continue;
    const n = 1 + Math.floor(r() * 4);
    for (let k = 0; k < n; k++) {
      const holder = new THREE.Group(), inner = new THREE.Group();
      const m = skClone(deerG.scene);
      m.position.set(-(dbb.min.x + dbb.max.x) / 2, -dbb.min.y, -(dbb.min.z + dbb.max.z) / 2);
      inner.add(m); inner.scale.setScalar(dsc * (0.85 + r() * 0.25)); inner.rotation.y = dAlongX ? 0 : Math.PI / 2;
      holder.add(inner);
      m.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; o.frustumCulled = false; } });
      const hx = x + (r() - 0.5) * 12, hz = z + (r() - 0.5) * 12;
      holder.position.set(hx, surfaceAt(hx, hz), hz); holder.rotation.y = r() * 6.28;
      const mixer = new THREE.AnimationMixer(m); const act = mixer.clipAction(clip); act.play(); act.time = r() * clip.duration;
      deer.push({ holder, mixer, act, home: new THREE.Vector2(hx, hz), yaw: holder.rotation.y, t: r() * 10, walk: r() < 0.5 });
      group.add(holder);
    }
    groups++;
  }
  attachAtmosphere(group);
  return {
    group, herdAt: firstHerd, deerAt: deer[0] ? deer[0].holder.position : null,
    update(dt, cam) {
      for (const h of herdGroups) { const dd = h.userData.c.distanceTo(cam); h.visible = dd < 650; for (const c of h.children) c.castShadow = !LOW && dd < 220; }
      for (const d of deer) {
        const dist = d.holder.position.distanceTo(cam);
        d.holder.visible = dist < 450;
        if (!d.holder.visible) continue;
        d.t -= dt;
        if (d.t < 0) { d.t = 4 + Math.random() * 8; d.walk = Math.random() < 0.55; d.yaw += (Math.random() - 0.5) * 1.6; const toHome = Math.atan2(d.home.x - d.holder.position.x, d.home.y - d.holder.position.z); if (Math.hypot(d.home.x - d.holder.position.x, d.home.y - d.holder.position.z) > 14) d.yaw = toHome; }
        d.act.paused = !d.walk;
        if (dist < 200) d.mixer.update(dt);
        d.holder.rotation.y += (d.yaw - d.holder.rotation.y) * Math.min(1, dt * 1.5);
        if (d.walk) {
          const sp = 0.7 * dt; d.holder.position.x += Math.sin(d.holder.rotation.y) * sp; d.holder.position.z += Math.cos(d.holder.rotation.y) * sp;
          d.holder.position.y = surfaceAt(d.holder.position.x, d.holder.position.z);
        }
      }
    },
    credits: ['“Game ready Cow model” by sayan art, CC BY 4.0', '“animated low poly deer game ready” by creosine, CC BY 4.0'],
  };
}
