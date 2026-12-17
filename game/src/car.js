import * as THREE from 'three';

// Stylized compact electric crossover (glass greenhouse, light bar tail)
export function buildCar() {
  const car = new THREE.Group();
  const paint = new THREE.MeshPhysicalMaterial({ color: 0x8e1420, metalness: 0.15, roughness: 0.45, clearcoat: 0.6, clearcoatRoughness: 0.25, envMapIntensity: 0.6 });
  const glass = new THREE.MeshPhysicalMaterial({ color: 0x06080b, metalness: 0.85, roughness: 0.04, clearcoat: 1 });
  const black = new THREE.MeshStandardMaterial({ color: 0x0c0c0d, roughness: 0.7 });
  const tire = new THREE.MeshStandardMaterial({ color: 0x111112, roughness: 0.95 });
  const rim = new THREE.MeshStandardMaterial({ color: 0x9aa0a6, metalness: 0.9, roughness: 0.3 });
  const head = new THREE.MeshBasicMaterial({ color: new THREE.Color(2, 2, 1.9) });
  const tail = new THREE.MeshBasicMaterial({ color: new THREE.Color(1.2, 0.05, 0.05) });

  const body = new THREE.Shape();
  body.moveTo(-2.30, 0.34); body.lineTo(2.22, 0.34);
  body.quadraticCurveTo(2.40, 0.36, 2.40, 0.56);
  body.quadraticCurveTo(2.38, 0.80, 2.08, 0.88);
  body.quadraticCurveTo(1.40, 0.99, 0.66, 1.03);
  body.lineTo(-1.92, 1.06);
  body.quadraticCurveTo(-2.32, 1.04, -2.38, 0.82);
  body.quadraticCurveTo(-2.42, 0.46, -2.30, 0.34);
  const bg = new THREE.ExtrudeGeometry(body, { depth: 1.62, bevelEnabled: true, bevelThickness: 0.12, bevelSize: 0.08, bevelSegments: 5, curveSegments: 16 });
  bg.translate(0, 0, -0.81);
  const bm = new THREE.Mesh(bg, paint); bm.castShadow = true; car.add(bm);

  const cab = new THREE.Shape();
  cab.moveTo(0.78, 0.99);
  cab.quadraticCurveTo(0.25, 1.30, -0.22, 1.55);
  cab.quadraticCurveTo(-0.9, 1.68, -1.50, 1.58);
  cab.quadraticCurveTo(-2.05, 1.42, -2.20, 1.02);
  cab.lineTo(0.78, 0.99);
  const cg = new THREE.ExtrudeGeometry(cab, { depth: 1.26, bevelEnabled: true, bevelThickness: 0.16, bevelSize: 0.05, bevelSegments: 5, curveSegments: 16 });
  cg.translate(0, 0, -0.63);
  const cm = new THREE.Mesh(cg, glass); cm.castShadow = true; car.add(cm);

  const clad = new THREE.Mesh(new THREE.BoxGeometry(4.6, 0.16, 1.9), black); clad.position.set(0, 0.36, 0); car.add(clad);

  const hl = new THREE.BoxGeometry(0.06, 0.05, 0.42);
  for (const z of [-0.62, 0.62]) { const m = new THREE.Mesh(hl, head); m.position.set(2.36, 0.76, z); m.rotation.y = z * 0.25; car.add(m); }
  const tb = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.06, 1.7), tail); tb.position.set(-2.43, 0.92, 0); car.add(tb);

  const wheels = [];
  const tg = new THREE.CylinderGeometry(0.37, 0.37, 0.27, 28); tg.rotateX(Math.PI / 2);
  const rg = new THREE.CylinderGeometry(0.25, 0.25, 0.28, 10); rg.rotateX(Math.PI / 2);
  for (const x of [-1.46, 1.42]) for (const z of [-0.84, 0.84]) {
    const w = new THREE.Group();
    const t = new THREE.Mesh(tg, tire); t.castShadow = true;
    const r = new THREE.Mesh(rg, rim);
    w.add(t, r); w.position.set(x, 0.37, z);
    car.add(w); wheels.push(w);
  }

  // ambient occlusion under the body (the sun shadow comes from the detail shadow cascade)
  const c = document.createElement('canvas'); c.width = 256; c.height = 128;
  const g = c.getContext('2d');
  g.filter = 'blur(10px)'; g.fillStyle = 'rgba(0,0,0,0.78)';
  g.beginPath(); g.roundRect(30, 22, 196, 84, 26); g.fill();
  g.filter = 'blur(4px)'; g.fillStyle = 'rgba(0,0,0,0.55)';
  for (const [x, y] of [[57, 22], [197, 22], [57, 106], [197, 106]]) { g.beginPath(); g.ellipse(x, y, 16, 8, 0, 0, Math.PI * 2); g.fill(); }
  const sh = new THREE.Mesh(new THREE.PlaneGeometry(5.3, 2.5), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, opacity: 0.85 }));
  sh.rotation.x = -Math.PI / 2; sh.position.y = 0.025; sh.renderOrder = 1;
  car.add(sh);

  // headlights (spot) for night
  const spot = new THREE.SpotLight(0xfff2dd, 0, 110, 0.55, 0.55, 1.2);
  spot.position.set(2.2, 0.8, 0);
  const tgt = new THREE.Object3D(); tgt.position.set(30, -1.5, 0);
  car.add(spot, tgt); spot.target = tgt;

  return { car, wheels, paint, glass, head, tail, spot };
}
