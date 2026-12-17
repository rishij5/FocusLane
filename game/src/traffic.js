import * as THREE from 'three';
import { loadCar } from './carmodel.js';
import { roadAt, LANE } from './world.js';
import { attachAtmosphere } from './atmosphere.js';

// Light Hill Country traffic: oncoming pickups and cars in the other lane, and now and then a faster
// vehicle that comes up from behind and passes when the oncoming lane is clear.
const VARIANTS = [
  ['pickup90', 0xf2f2ee], ['pickup90', 0x7a1d1a], ['pickup2', null], ['suv', 0x23304a],
  ['pickup90', 0x3c4a3a], ['p911', 0x1d1d1f], ['suv', 0xb8b9b5], ['pickup2', null],
];

function glow(color, r) {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d'), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.25, 'rgba(255,255,255,0.6)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  const m = new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), color, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false });
  const s = new THREE.Sprite(m); s.scale.setScalar(r); return s;
}

export function createTraffic(scene, LOW = false) {
  const pool = [];
  let density = 'light', loading = null, tNext = 8, tLead = 40;
  const tmp = {}, fwd = new THREE.Vector3(), up = new THREE.Vector3(), right = new THREE.Vector3(), basis = new THREE.Matrix4(), z = new THREE.Vector3();
  const headMats = [], tailMats = [];

  async function load() {
    for (const [key, color] of (LOW ? VARIANTS.slice(0, 4) : VARIANTS)) {
      const m = await loadCar(key, { color: color ?? undefined, noLights: true, simplify: LOW ? 0.25 : 0, merge: LOW });
      m.car.visible = false;
      m.car.traverse((o) => { o.layers.enable(5); if (o.renderOrder !== 1) o.layers.enable(8); if (LOW) { o.layers.disable(0); o.layers.enable(9); } });   // Low: kept out of the cached shadow map
      // night glows (headlights + tail lights)
      const L = m.size.x / 2, W = m.size.z / 2;
      for (const zz of [-W * 0.7, W * 0.7]) {
        const h = glow(0xfff1d6, 0.5); h.position.set(L - 0.05, 0.78, zz); h.material.opacity = 0; headMats.push(h.material); m.car.add(h);
        const t = glow(0xff2010, 0.32); t.position.set(-L + 0.05, 0.85, zz); t.material.opacity = 0; tailMats.push(t.material); m.car.add(t);
      }
      attachAtmosphere(m.car);   // fog/sky uniforms must exist before the first draw
      scene.add(m.car);
      pool.push({ m, active: false, s: 0, dir: 1, speed: 0, lane: 1, pass: 0, passed: false });
    }
  }
  function start() { if (!loading) loading = load().catch((e) => console.error('traffic', e)); return loading; }

  function place(v, dt) {
    roadAt(v.s, tmp);
    const d = v.dir;
    fwd.set(tmp.tx * d, tmp.grade * d, tmp.tz * d).normalize();
    right.set(tmp.rx * d, 0, tmp.rz * d).normalize();
    up.crossVectors(right, fwd).normalize();
    z.crossVectors(fwd, up);
    basis.makeBasis(fwd, up, z);
    v.m.car.quaternion.setFromRotationMatrix(basis);
    const off = LANE * v.lane * d;       // lane +1 = own right lane, -1 = passing lane
    v.m.car.position.set(tmp.x + tmp.rx * off, tmp.y + 0.06, tmp.z + tmp.rz * off);
    const q2 = roadAt(v.s + 6 * d, {});
    const cr = (tmp.tz * q2.tx - tmp.tx * q2.tz) * d;
    const kap = Math.asin(THREE.MathUtils.clamp(cr, -1, 1)) / 6;
    v.m.update(dt, v.speed, kap, 0);
  }

  function update(dt, playerS, playerSpeed, onPass) {
    if (!pool.length || density === 'off') { for (const v of pool) if (v.active) { v.active = false; v.m.car.visible = false; } return; }
    const free = () => { const f = pool.filter((v) => !v.active); return f.length ? f[Math.floor(Math.random() * f.length)] : null; };
    // spawns
    tNext -= dt; tLead -= dt;
    if (tNext <= 0) {
      tNext = density === 'light' ? 35 + Math.random() * 75 : 12 + Math.random() * 28;
      const v = free();
      if (v) Object.assign(v, { active: true, s: playerS + 700 + Math.random() * 200, dir: -1, speed: 24 + Math.random() * 5, lane: 1, pass: 0, passed: false });
    }
    if (tLead <= 0) {
      tLead = density === 'light' ? 90 + Math.random() * 120 : 40 + Math.random() * 60;
      const v = free();
      if (v) Object.assign(v, { active: true, s: playerS - 260, dir: 1, speed: playerSpeed + 4 + Math.random() * 3, lane: 1, pass: 0, passed: false });
    }
    for (const v of pool) {
      if (!v.active) continue;
      v.s += v.speed * v.dir * dt;
      const rel = v.s - playerS;
      if (v.dir > 0) {
        // overtaking: pull into the other lane when close behind, if nothing is coming
        const clear = !pool.some((o) => o.active && o.dir < 0 && o.s - playerS < 450 && o.s - playerS > -20);
        if (rel > -28 && rel < 22 && (v.pass > 0 || clear)) v.pass = Math.min(1, v.pass + dt * 0.45);
        else if (rel >= 22) v.pass = Math.max(0, v.pass - dt * 0.35);
        else if (!clear && rel > -30 && v.pass === 0) v.speed = Math.min(v.speed, playerSpeed);   // wait behind
        v.lane = 1 - 2 * THREE.MathUtils.smoothstep(v.pass, 0, 1);
        if (rel > 900) { v.active = false; v.m.car.visible = false; continue; }
      } else if (rel < -260) { v.active = false; v.m.car.visible = false; continue; }
      if (!v.passed && v.dir < 0 && rel < 0) { v.passed = true; onPass && onPass(v); }
      v.m.car.visible = true;
      place(v, dt);
    }
  }
  function setLights(head, tail) {
    for (const m of headMats) m.opacity = head;
    for (const m of tailMats) m.opacity = tail;
  }
  return {
    start, update, setLights,
    debugSpawn(playerS) {
      const f = pool.filter((v) => !v.active);
      if (f[0]) Object.assign(f[0], { active: true, s: playerS + 55, dir: -1, speed: 26, lane: 1, pass: 0, passed: false });
      if (f[1]) Object.assign(f[1], { active: true, s: playerS + 30, dir: 1, speed: 27, lane: 1, pass: 0, passed: false });
      if (f[2]) Object.assign(f[2], { active: true, s: playerS + 140, dir: -1, speed: 26, lane: 1, pass: 0, passed: false });
    },
    setDensity(d) { density = d; },
    get density() { return density; },
    roots: () => pool.filter((v) => v.active).map((v) => v.m.car),
    nearest: (p) => pool.filter((v) => v.active).reduce((a, v) => Math.min(a, v.m.car.position.distanceTo(p)), 1e9),
    credits: () => [...new Set(pool.map((v) => v.m.spec.credit))],
  };
}
