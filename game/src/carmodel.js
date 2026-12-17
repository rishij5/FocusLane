import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { MeshoptSimplifier } from 'meshoptimizer';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// Low: collapse every rigid part that shares a material into one mesh (a car is ~80 pieces; each piece
// costs a draw call in the scene, shadow and motion-vector passes)
function mergeRigid(root) {
  root.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert(), m = new THREE.Matrix4();
  const groups = new Map(), victims = [];
  const visibleChain = (o) => { for (let p = o; p && p !== root; p = p.parent) if (!p.visible || (p !== o && p.userData.pivot)) return false; return true; };
  root.traverse((o) => {
    if (!o.isMesh || o.isSkinnedMesh || Array.isArray(o.material) || o.userData.noMerge || !visibleChain(o)) return;
    const g = o.geometry, keys = Object.keys(g.attributes).filter((k) => ['position', 'normal', 'uv'].includes(k)).sort();
    if (!keys.includes('position') || !keys.includes('normal')) return;
    const key = o.material.uuid + '|' + keys.join(',') + '|' + o.castShadow + '|' + o.renderOrder;
    if (!groups.has(key)) groups.set(key, { mat: o.material, cast: o.castShadow, ro: o.renderOrder, keys, list: [] });
    groups.get(key).list.push(o); victims.push(o);
  });
  let n = 0;
  for (const G of groups.values()) {
    if (G.list.length < 2) { const i = victims.indexOf(G.list[0]); if (i >= 0) victims.splice(i, 1); continue; }
    const geos = G.list.map((o) => {
      const src = o.geometry, ng = new THREE.BufferGeometry();
      for (const k of G.keys) {   // de-quantize (meshopt-compressed models use normalized ints)
        const a = src.attributes[k], f = new Float32Array(a.count * a.itemSize);
        for (let i = 0; i < a.count; i++) for (let c = 0; c < a.itemSize; c++) f[i * a.itemSize + c] = a.getComponent(i, c);
        ng.setAttribute(k, new THREE.BufferAttribute(f, a.itemSize));
      }
      ng.setIndex(src.index ? Array.from(src.index.array) : Array.from({ length: src.attributes.position.count }, (_, i) => i));
      ng.applyMatrix4(m.multiplyMatrices(inv, o.matrixWorld));
      return ng;
    });
    const merged = mergeGeometries(geos, false); if (!merged) continue;
    const mesh = new THREE.Mesh(merged, G.mat);
    mesh.castShadow = G.cast; mesh.receiveShadow = true; mesh.renderOrder = G.ro;
    root.add(mesh); n++;
  }
  for (const o of victims) if (o.parent) o.parent.remove(o);
  return n;
}

// Low quality: cut the triangle count of a loaded model (the car is drawn 3x a frame: scene, shadow, motion vectors)
async function simplifyScene(root, ratio) {
  await MeshoptSimplifier.ready;
  const done = new Map(); let before = 0, after = 0;
  root.traverse((o) => {
    if (!o.isMesh || o.isSkinnedMesh) return;
    const g = o.geometry;
    if (done.has(g)) { o.geometry = done.get(g); return; }
    const pos = g.attributes.position, n = pos.count;
    const idx = g.index ? Uint32Array.from(g.index.array) : Uint32Array.from({ length: n }, (_, i) => i);
    before += idx.length / 3;
    if (idx.length < 3000 * 3) { done.set(g, g); after += idx.length / 3; return; }
    const P = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { P[i * 3] = pos.getX(i); P[i * 3 + 1] = pos.getY(i); P[i * 3 + 2] = pos.getZ(i); }
    const [out, err] = MeshoptSimplifier.simplify(idx, P, 3, Math.floor(idx.length * ratio / 3) * 3, 0.01, []);
    const g2 = g.clone(); g2.setIndex(new THREE.BufferAttribute(out, 1));
    done.set(g, g2); o.geometry = g2; after += out.length / 3;
  });
  return [before, after];
}

// Real car models (Sketchfab, CC licensed; simplified + meshopt-compressed offline).
// Each spec says which nodes are wheels, which steer, which material is the body paint, and where the
// driver's eyes are. The loader turns the model so its nose points down +x (the sim's car frame:
// x forward, y up, z right), sets it on the ground, and puts each wheel on its own pivot so it can spin/steer.
export const CARS = {
  suv: {
    name: 'SUV', file: 'cars/suv.js', length: 4.4,
    front: ['DEF-Wheel.Ft.L', 'DEF-Wheel.Ft.R'], rear: ['DEF-Wheel.Bk.L', 'DEF-Wheel.Bk.R'],
    steerOnly: ['DEF-WheelBrake.Ft.L', 'DEF-WheelBrake.Ft.R'], spinSteer: true,
    paint: ['carpaint_metalic_green'], paintColor: 0xb9bdbf, metallic: 0.55,
    tail: ['red_illum', 'red_illumB', 'glass_red', 'glass_red_bumpB'], head: ['material_22', 'glass_bumpL'],
    hide: [], eye: [-0.15, 1.28, -0.36],
    credit: '“Suv Car” by Futurealiti, CC BY 4.0 (sketchfab.com/3d-models/suv-car-a8cb5f05f13341af8b1cfc0958f88260)',
  },
  pickup90: {
    name: 'Pickup', file: 'cars/pickup90.js', length: 5.25,
    front: ['UTLTRUCK90_WheelStock_FL', 'UTLTRUCK90_WheelStock_FR'], rear: ['UTLTRUCK90_WheelStock_RL', 'UTLTRUCK90_WheelStock_RR'],
    steerOnly: [], spinSteer: true, paint: [], tint: { UTLTRUCK90_Bodymat: 0xffffff },
    tail: [], head: [], hide: [], eye: [-0.25, 1.55, -0.4],
    credit: '“Lightbody ’90 MD Pickup” by Daniel Zhabotinsky, CC BY 4.0',
  },
  pickup2: {
    name: 'Work truck', file: 'cars/pickup2.js', length: 5.4, traffic: true, fwd: [0, 0, 1],
    front: [], rear: [], steerOnly: [], spinSteer: false, paint: [], tail: [], head: [], hide: [], eye: [0, 1.5, 0],
    credit: '“Pickup Truck” by 00amza, CC BY 4.0',
  },
  p911: {
    name: '911', file: 'cars/p911.js', length: 4.52,
    front: ['Cylinder.000'], rear: ['Cylinder.001'], steerOnly: [], spinSteer: false,   // wheels come as axle pairs
    paint: ['paint'], paintColor: 0x9fa9a8, metallic: 0.35,
    nose: 'bumper_front.004', tail: [], head: ['lights'], hide: ['Plane', 'Hemi', 'Hemi.001'], eye: [0.9, 1.1, 0],
    credit: '“(FREE) Porsche 911 Carrera 4S” by Karol Miklas, CC BY-SA 4.0 (sketchfab.com/3d-models/free-porsche-911-carrera-4s-d01b254483794de3819786d93e0e1ebf)',
  },
};

const loader = new GLTFLoader();
loader.setMeshoptDecoder(MeshoptDecoder);

function aoBlob(len, wid) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 128;
  const g = c.getContext('2d');
  g.filter = 'blur(10px)'; g.fillStyle = 'rgba(0,0,0,0.8)';
  g.beginPath(); g.roundRect(26, 20, 204, 88, 28); g.fill();
  const sh = new THREE.Mesh(new THREE.PlaneGeometry(len * 1.12, wid * 1.2), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, opacity: 0.8 }));
  sh.rotation.x = -Math.PI / 2; sh.position.y = 0.025; sh.renderOrder = 1;
  return sh;
}

// models ship as same-origin scripts holding the GLB as base64 (artifact pages can't fetch() files)
const binCache = {};
export async function loadGLB(key, file) {
  if (!binCache[key]) {
    if (!(window.__CARS && window.__CARS[key])) {
      await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = file || `cars/${key}.js`; sc.onload = res; sc.onerror = () => rej(new Error('model file ' + key)); document.head.appendChild(sc); });
    }
    binCache[key] = Uint8Array.from(atob(window.__CARS[key]), (c) => c.charCodeAt(0));
  }
  return loader.parseAsync(binCache[key].buffer.slice(0), '');
}
export async function loadCar(key, opts = {}) {
  const spec = CARS[key];
  const gltf = await loadGLB(key, spec.file);
  const scene = gltf.scene;
  if (opts.simplify) { try { const [b, a] = await simplifyScene(scene, opts.simplify); console.log(`[low] ${key}: ${Math.round(b / 1e3)}k -> ${Math.round(a / 1e3)}k tris`); } catch (e) { console.warn('simplify failed', e); } }
  const byName = (n) => scene.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(n)) || scene.getObjectByName(n);
  for (const n of spec.hide) { const o = byName(n); if (o) o.visible = false; }
  scene.traverse((o) => { if (o.isLight) o.visible = false; });

  // orient: nose toward +x
  const car = new THREE.Group(), model = new THREE.Group(), body = new THREE.Group();
  model.add(scene); body.add(model); car.add(body);
  car.updateMatrixWorld(true);
  const boxOf = (objs) => { const b = new THREE.Box3(); for (const o of objs) { o.updateMatrixWorld(true); o.traverse((m) => { if (m.isMesh && m.visible) b.expandByObject(m, true); }); } return b; };
  const visBox = () => { const b = new THREE.Box3(); scene.traverse((m) => { if (m.isMesh && m.visible && m.parent.visible) b.expandByObject(m, true); }); return b; };
  let bb = visBox();
  const size = bb.getSize(new THREE.Vector3()), ctr = bb.getCenter(new THREE.Vector3());
  // the vertical axis is the smallest extent; with Sketchfab exports y is already up
  const frontC = boxOf(spec.front.map((n) => byName(n)).filter(Boolean)).getCenter(new THREE.Vector3());
  const rearC = boxOf(spec.rear.map((n) => byName(n)).filter(Boolean)).getCenter(new THREE.Vector3());
  const nose = spec.nose && byName(spec.nose);
  const dir = spec.fwd ? new THREE.Vector3(...spec.fwd) : nose ? boxOf([nose]).getCenter(new THREE.Vector3()).sub(ctr) : frontC.clone().sub(rearC);
  dir.y = 0; dir.normalize();
  model.rotation.y = Math.atan2(dir.z, dir.x);   // nose -> +x
  car.updateMatrixWorld(true);
  bb = visBox(); bb.getSize(size);
  const s = spec.length / Math.max(size.x, 1e-3);
  model.scale.setScalar(s);
  car.updateMatrixWorld(true);
  bb = visBox(); bb.getCenter(ctr);
  model.position.set(-ctr.x, -bb.min.y, -ctr.z);
  car.updateMatrixWorld(true);
  bb = visBox(); bb.getSize(size);

  // materials
  const paint = new THREE.MeshPhysicalMaterial({ color: opts.color ?? spec.paintColor, metalness: spec.metallic, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.08, envMapIntensity: 1.0 });
  const tails = [], heads = [];
  scene.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = true; o.receiveShadow = true;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const out = mats.map((m) => {
      if (spec.paint.includes(m.name)) return paint;
      if (spec.tint && spec.tint[m.name] !== undefined) { m = m.clone(); m.color.set(opts.color ?? spec.tint[m.name]); return m; }
      if (m.transparent || m.opacity < 0.9 || /glass|window/i.test(m.name)) {
        m.transparent = true; m.depthWrite = false; o.castShadow = /window|glass_clear/i.test(m.name) ? false : o.castShadow;
        if (m.opacity < 0.08) { m.opacity = 0.18; m.color?.setRGB(0.05, 0.06, 0.07); m.roughness = 0.02; m.metalness = 0.0; }
      }
      if (spec.tail.includes(m.name)) { m.emissive = new THREE.Color(1, 0.02, 0.01); m.emissiveIntensity = 0.3; tails.push(m); }
      if (spec.head.includes(m.name)) { m.emissive = new THREE.Color(1, 0.96, 0.9); m.emissiveIntensity = 0.0; heads.push(m); }
      return m;
    });
    o.material = Array.isArray(o.material) ? out : out[0];
  });

  // wheels on pivots: steer (y) -> spin (z)
  const wheels = [], steer = [];
  const mkPivot = (names, front) => {
    for (const n of names) {
      const w = byName(n); if (!w) continue;
      const c = boxOf([w]).getCenter(new THREE.Vector3());
      const st = new THREE.Group(), sp = new THREE.Group(); st.userData.pivot = sp.userData.pivot = true;
      st.position.copy(c); car.add(st); st.add(sp); st.updateMatrixWorld(true);
      sp.attach(w);
      wheels.push({ spin: sp, r: Math.max(0.2, boxOf([w]).getSize(new THREE.Vector3()).y / 2) });
      if (front && spec.spinSteer) steer.push(st);
    }
  };
  mkPivot(spec.front, true); mkPivot(spec.rear, false);
  for (const n of spec.steerOnly) {
    const w = byName(n); if (!w) continue;
    const c = boxOf([w]).getCenter(new THREE.Vector3());
    const st = new THREE.Group(); st.userData.pivot = true; st.position.copy(c); car.add(st); st.updateMatrixWorld(true); st.attach(w); steer.push(st);
  }
  const fx = wheels.length ? Math.max(...wheels.map((w) => w.spin.parent.position.x)) : 1.4;
  const rx = wheels.length ? Math.min(...wheels.map((w) => w.spin.parent.position.x)) : -1.4;
  const wheelbase = Math.max(2, fx - rx);

  if (opts.merge) {
    const before = (() => { let k = 0; car.traverse((o) => { if (o.isMesh) k++; }); return k; })();
    mergeRigid(body); for (const w of wheels) mergeRigid(w.spin); for (const st of steer) mergeRigid(st);
    let after = 0; car.traverse((o) => { if (o.isMesh) after++; });
    console.log(`[low] ${key}: ${before} -> ${after} meshes`);
  }
  car.add(aoBlob(size.x, size.z));
  // headlight beam for night driving
  const spot = new THREE.SpotLight(0xfff2dd, 0, 110, 0.55, 0.55, 1.2);
  spot.position.set(size.x / 2 - 0.1, 0.75, 0);
  const tgt = new THREE.Object3D(); tgt.position.set(30, -1.5, 0);
  if (!opts.noLights) { car.add(spot, tgt); spot.target = tgt; }

  // simple suspension state
  const sus = { pitch: 0, roll: 0, pv: 0, rv: 0, t: Math.random() * 100 };
  function update(dt, speed, curvature, gradeRate) {
    let spinA = 0;
    for (const w of wheels) { w.spin.rotation.z -= (speed * dt) / w.r; spinA = w.spin.rotation.z; }
    const a = Math.atan(wheelbase * curvature);
    for (const st of steer) st.rotation.y += (-a - st.rotation.y) * Math.min(1, dt * 6);
    // body: roll from lateral g, pitch from grade changes, small road texture
    sus.t += dt * speed;
    const latG = speed * speed * curvature;
    const tRoll = THREE.MathUtils.clamp(-latG * 0.0045, -0.035, 0.035);
    const tPitch = THREE.MathUtils.clamp(gradeRate * 0.6, -0.02, 0.02) + 0.0012 * Math.sin(sus.t * 0.9) * Math.sin(sus.t * 0.37);
    const k = 40, c = 9;
    sus.rv += ((tRoll - sus.roll) * k - sus.rv * c) * dt; sus.roll += sus.rv * dt;
    sus.pv += ((tPitch - sus.pitch) * k - sus.pv * c) * dt; sus.pitch += sus.pv * dt;
    body.rotation.set(sus.roll, 0, sus.pitch);
    body.position.y = 0.006 * Math.sin(sus.t * 1.7) * Math.sin(sus.t * 0.53);
  }
  function setLights(headK, tailK) {
    for (const m of heads) m.emissiveIntensity = headK;
    for (const m of tails) m.emissiveIntensity = tailK;
  }
  return { car, wheels, paint, spot, update, setLights, spec, size, eye: new THREE.Vector3(...spec.eye) };
}
