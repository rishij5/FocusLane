import * as THREE from 'three';
import { Tree } from '@dgreenheck/ez-tree';
import { mulberry32, n2, smooth } from './noise.js';
import { HALF, heightAt, surfaceAt, distAt, groveDensity, ROCK, RES, CELL } from './world.js';
import { TRANSLUCENT } from './atmosphere.js';

const rnd = mulberry32(4242);

// Hill Country species from ez-tree presets, scaled to real sizes
const SPECIES = [
  { name: 'live oak', bk: 'oakbark', preset: 'Oak Small', seed: 11, sxz: 0.155, sy: 0.105, tint: 0xd2dcae, leafScale: 1.25, leafCount: 0.8 },
  { name: 'live oak b', bk: 'oakbark', preset: 'Oak Medium', seed: 77, sxz: 0.10, sy: 0.07, tint: 0xc8d4a2, leafScale: 1.3, leafCount: 0.55 },
  { name: 'ashe juniper', bk: 'cedarbark', preset: 'Bush 3', seed: 15, sxz: 0.15, sy: 0.27, tint: 0x9fb79c, leafScale: 1.25, leafCount: 0.9 },
  { name: 'cedar scrub', bk: 'cedarbark', preset: 'Bush 3', seed: 9, sxz: 0.10, sy: 0.13, tint: 0xa4ba9c, leafScale: 1.15, leafCount: 0.8 },
  { name: 'shin oak', bk: 'oakbark', preset: 'Bush 1', seed: 3, sxz: 0.075, sy: 0.075, tint: 0xdde2a8, leafScale: 1.2, leafCount: 0.6 },
  { name: 'agarita', bk: 'oakbark', preset: 'Bush 2', seed: 21, sxz: 0.05, sy: 0.045, tint: 0xb9c9b6, leafScale: 1.0, leafCount: 0.9 },
];
const VIEWS = 8, TS = 384;
export const FADE = { uNearR: { value: 45 }, uMidR: { value: 130 }, uBand: { value: 10 }, uFrameN: { value: 0 }, uTemporal: { value: 1 } };
const DITHER = `float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }\nfloat wdither(vec3 w){ vec3 c = floor(w * 9.0); return fract(sin(dot(c, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }`;

function leafNormals(geo) {
  geo.computeBoundingBox();
  const c = new THREE.Vector3(); geo.boundingBox.getCenter(c);
  const sz = new THREE.Vector3(); geo.boundingBox.getSize(sz);
  c.y -= sz.y * 0.15;
  const p = geo.attributes.position, n = geo.attributes.normal, v = new THREE.Vector3(), o = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.set((p.getX(i) - c.x) / sz.x, (p.getY(i) - c.y) / sz.y, (p.getZ(i) - c.z) / sz.z).normalize();
    o.set(n.getX(i), n.getY(i), n.getZ(i));
    v.lerp(o, 0.2).normalize();
    n.setXYZ(i, v.x, v.y, v.z);
  }
}

function windHook(mat, uniforms, amt, leaves, mode = 0) {
  mat.customProgramCacheKey = () => `wind|${amt}|${leaves}|${mode}`;
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uniforms.uTime; sh.uniforms.uGust = uniforms.uGust; Object.assign(sh.uniforms, FADE);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime; uniform float uGust; varying float vFadeD; varying float vTreeR;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vec3 ip = vec3(0.0);
        #ifdef USE_INSTANCING
          ip = instanceMatrix[3].xyz;
        #endif
        vFadeD = distance((modelMatrix * vec4(ip, 1.0)).xz, cameraPosition.xz);
        vTreeR = fract(sin(dot(ip.xz, vec2(12.9898, 78.233))) * 43758.5453);
        float sw = (sin(uTime*1.0 + ip.x*0.05 + ip.z*0.07)*0.6 + sin(uTime*2.3 + ip.x*0.13)*0.25) * (0.45 + uGust*1.4);
        float k = max(position.y*0.1 - 0.5, 0.0) * ${amt.toFixed(4)};
        transformed.x += sw * k; transformed.z += sw * k * 0.6;
        ${leaves ? 'transformed += normal * sin(uTime*(5.0 + uGust*4.0) + dot(position, vec3(0.7,1.3,0.9)) + ip.x) * (0.12 + uGust*0.25);' : ''}`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNearR, uMidR, uBand, uFrameN, uTemporal; varying float vFadeD; varying float vTreeR;\n' + DITHER)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        { float n = uTemporal > 0.5 ? fract(ign(gl_FragCoord.xy) + uFrameN) : vTreeR; float s1 = smoothstep(uNearR, uNearR + uBand, vFadeD), s2 = smoothstep(uMidR, uMidR + uBand, vFadeD);
          ${mode === 0 ? 'if (n > 1.0 - s1) discard;' : 'if (n < 1.0 - s1 || n > 1.0 - s2) discard;'} }`);
    if (leaves) sh.fragmentShader = sh.fragmentShader
      .replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal = normalize(vNormal);')
      .replace('#include <alphatest_fragment>', 'diffuseColor.a = clamp(diffuseColor.a * (1.0 + 2.5*clamp(length(vViewPosition)/60.0, 0.0, 1.0)), 0.0, 1.0);\n#include <alphatest_fragment>')
      .replace('#include <opaque_fragment>', TRANSLUCENT);
  };
}

// ---- bake each species from 8 directions into an albedo atlas ----
function normalMat(map) {
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide, uniforms: { map: { value: map } },
    vertexShader: 'varying vec3 vN; varying vec2 vUv; void main(){ vUv = uv; vN = normalize(normalMatrix * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: 'uniform sampler2D map; varying vec3 vN; varying vec2 vUv; void main(){ ' + (map ? 'if (texture2D(map, vUv).a < 0.45) discard; ' : '') + 'gl_FragColor = vec4(normalize(vN)*0.5+0.5, 1.0); }',
  });
}
function bakeAtlas(renderer, detail) {
  const a = bakePass(renderer, detail, false), n = bakePass(renderer, detail, true);
  return { tex: a.tex, ntex: n.tex, sizes: a.sizes };
}
function bakePass(renderer, detail, normals) {
  const rows = detail.length;
  const rt = new THREE.WebGLRenderTarget(VIEWS * TS, rows * TS, { type: THREE.UnsignedByteType });
  rt.texture.generateMipmaps = true; rt.texture.minFilter = THREE.LinearMipmapLinearFilter; rt.texture.magFilter = THREE.LinearFilter;
  const scene = new THREE.Scene(), cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 200);
  const prevClear = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha(), prevAuto = renderer.autoClear, prevTM = renderer.toneMapping;
  renderer.autoClear = false; renderer.toneMapping = THREE.NoToneMapping;
  renderer.setRenderTarget(rt); renderer.setClearColor(normals ? new THREE.Color(0.5, 0.5, 1.0) : new THREE.Color(0.2, 0.24, 0.13), 0); renderer.clear();
  const sizes = [];
  detail.forEach((D, r) => {
    const g = new THREE.Group();
    const bm = new THREE.Mesh(D.bi.geometry, normals ? normalMat(null) : new THREE.MeshBasicMaterial({ map: D.barkMap, color: 0x9a8f84 }));
    const lm = new THREE.Mesh(D.li.geometry, normals ? normalMat(D.li.material.map) : new THREE.MeshBasicMaterial({ map: D.li.material.map, color: new THREE.Color(D.sp.tint).multiplyScalar(0.92), alphaTest: 0.45, side: THREE.DoubleSide }));
    g.add(bm, lm); g.scale.set(D.sp.sxz, D.sp.sy, D.sp.sxz); g.updateMatrixWorld(true);
    scene.add(g);
    const box = new THREE.Box3().setFromObject(g), c = new THREE.Vector3(), s = new THREE.Vector3();
    box.getCenter(c); box.getSize(s);
    const S = Math.max(s.x, s.z, s.y) * 1.04;
    sizes.push(S);
    for (let v = 0; v < VIEWS; v++) {
      const a = (v / VIEWS) * Math.PI * 2;
      cam.position.set(c.x + Math.sin(a) * 80, box.min.y + S / 2, c.z + Math.cos(a) * 80);
      cam.lookAt(c.x, box.min.y + S / 2, c.z);
      cam.left = -S / 2; cam.right = S / 2; cam.top = S / 2; cam.bottom = -S / 2; cam.updateProjectionMatrix();
      rt.viewport.set(v * TS, r * TS, TS, TS); rt.scissor.set(v * TS, r * TS, TS, TS); rt.scissorTest = true;
      renderer.setRenderTarget(rt);
      renderer.render(scene, cam);
    }
    scene.remove(g);
  });
  rt.scissorTest = false; rt.viewport.set(0, 0, VIEWS * TS, rows * TS);
  renderer.setRenderTarget(null);
  renderer.autoClear = prevAuto; renderer.toneMapping = prevTM; renderer.setClearColor(prevClear, prevAlpha);
  return { tex: rt.texture, sizes };
}

// billboard impostor shader patch (shared by colour + shadow-depth passes)
const IMP_VERT_PARS = `
  attribute vec3 aPos; attribute float aSize; attribute float aRot; attribute float aSp; attribute float aHue;
  uniform vec3 uLod; uniform float uNear; uniform float uRows; uniform float uFar; uniform float uShadowAll; uniform float uKeep;
  varying vec2 vImpUv; varying vec2 vImpUv2; varying float vFrT; varying float vHue; varying vec3 vRgt; varying vec3 vToC; varying float vFadeD; varying float vTreeR; varying float vSp;`;
const IMP_VERT = `
  vec3 toC = cameraPosition - aPos;
  vec2 d2 = normalize(toC.xz + 1e-5);
  vec3 rightV = vec3(d2.y, 0.0, -d2.x);
#ifdef IMP_DEPTH
  // shadow passes: LOD rule follows the viewer (uLod), not the light; the far cascade gets every tree
  float dl = distance(aPos.xz, uLod.xz);
  float show = uShadowAll > 0.5 ? (dl > uFar ? 0.0 : 1.0) : ((dl < uNear - 4.0 || dl > uFar) ? 0.0 : 1.0);
  vFadeD = uShadowAll > 0.5 ? 1e6 : dl;
#else
  float dl = distance(aPos.xz, cameraPosition.xz);
  float show = (dl < uNear - 4.0 || dl > uFar) ? 0.0 : 1.0;
  vFadeD = dl;
#endif
  vTreeR = fract(sin(dot(aPos.xz, vec2(12.9898, 78.233))) * 43758.5453);
  // Low: thin out only the far trees (every tree is kept within ~200 m)
  if (vTreeR > mix(1.0, uKeep, smoothstep(200.0, 450.0, dl))) show = 0.0;
  vec3 transformed = aPos + (rightV * position.x + vec3(0.0, position.y, 0.0)) * aSize * show;
  transformed -= vec3(d2.x, 0.0, d2.y) * aSize * 0.15 * show; // tuck behind centre so it sits in the canopy volume
  float ang = atan(d2.x, d2.y) - aRot;
  float fa = ang / 6.2831853 * ${VIEWS.toFixed(1)};
  fa = mod(fa, ${VIEWS.toFixed(1)}); if (fa < 0.0) fa += ${VIEWS.toFixed(1)};
  float f0 = floor(fa), f1 = mod(f0 + 1.0, ${VIEWS.toFixed(1)});
  vFrT = fa - f0;
  vImpUv = vec2((f0 + uv.x) / ${VIEWS.toFixed(1)}, (aSp + uv.y) / uRows);
  vImpUv2 = vec2((f1 + uv.x) / ${VIEWS.toFixed(1)}, (aSp + uv.y) / uRows);
  vHue = aHue; vSp = aSp; vRgt = rightV; vToC = vec3(d2.x, 0.0, d2.y);`;

function impGeo(base, atlas, trees) {
  const geo = new THREE.InstancedBufferGeometry();
  geo.index = base.index; geo.setAttribute('position', base.attributes.position); geo.setAttribute('uv', base.attributes.uv); geo.setAttribute('normal', base.attributes.normal);
  const n = trees.length, P = new Float32Array(n * 3), S = new Float32Array(n), R = new Float32Array(n), Sp = new Float32Array(n), Hu = new Float32Array(n);
  trees.forEach((t, i) => { P.set([t.x, t.y, t.z], i * 3); S[i] = atlas.sizes[t.si] * t.s; R[i] = t.rot; Sp[i] = t.si; Hu[i] = Math.floor(t.hue * 100) + t.tint * 0.99; });
  geo.setAttribute('aPos', new THREE.InstancedBufferAttribute(P, 3)); geo.setAttribute('aSize', new THREE.InstancedBufferAttribute(S, 1));
  geo.setAttribute('aRot', new THREE.InstancedBufferAttribute(R, 1)); geo.setAttribute('aSp', new THREE.InstancedBufferAttribute(Sp, 1));
  geo.setAttribute('aHue', new THREE.InstancedBufferAttribute(Hu, 1));
  geo.instanceCount = n;
  // bounds for frustum culling (whole tile, trees up to ~25 m tall)
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9, z0 = 1e9, z1 = -1e9;
  for (const t of trees) { x0 = Math.min(x0, t.x); x1 = Math.max(x1, t.x); y0 = Math.min(y0, t.y); y1 = Math.max(y1, t.y); z0 = Math.min(z0, t.z); z1 = Math.max(z1, t.z); }
  geo.boundingBox = new THREE.Box3(new THREE.Vector3(x0 - 15, y0 - 2, z0 - 15), new THREE.Vector3(x1 + 15, y1 + 30, z1 + 15));
  geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
  return geo;
}
// distant trees as camera-facing cards (8 baked views + normals), split into tiles so off-screen ones are skipped
function buildImpostors(atlas, trees, lod, maxDist, keep = 1) {
  const base = new THREE.PlaneGeometry(1, 1); base.translate(0, 0.5, 0);
  const U = { uKeep: { value: keep }, uSpTint: { value: SPECIES.map(() => new THREE.Color(1, 1, 1)) }, uLod: lod.center, uNear: FADE.uMidR, uBand: FADE.uBand, uFrameN: FADE.uFrameN, uTemporal: FADE.uTemporal, uRows: { value: SPECIES.length }, uFar: { value: maxDist }, uShadowAll: { value: 0 }, uAtlas: { value: atlas.tex }, uNAtlas: { value: atlas.ntex } };
  const patch = (sh, depth) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + IMP_VERT_PARS)
      .replace('#include <begin_vertex>', IMP_VERT);
    if (!depth) sh.vertexShader = sh.vertexShader.replace('#include <beginnormal_vertex>', `
        vec3 tc = normalize(vec3(cameraPosition.x - aPos.x, 0.0, cameraPosition.z - aPos.z) + 1e-5);
        vec3 rv = vec3(tc.z, 0.0, -tc.x);
        vec3 objectNormal = normalize(tc * 0.55 + rv * (uv.x - 0.5) * 1.5 + vec3(0.0, 1.0, 0.0) * (uv.y - 0.3) * 1.3);`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D uAtlas; uniform sampler2D uNAtlas; uniform float uBand; uniform float uNear; uniform float uFrameN; uniform float uTemporal; uniform vec3 uSpTint[6]; varying vec2 vImpUv; varying vec2 vImpUv2; varying float vFrT; varying float vHue; varying vec3 vRgt; varying vec3 vToC; varying float vFadeD; varying float vTreeR; varying float vSp;\n' + DITHER)
      .replace('#include <map_fragment>', `if ((uTemporal > 0.5 ? fract(ign(gl_FragCoord.xy) + uFrameN) : vTreeR) < 1.0 - smoothstep(uNear, uNear + uBand, vFadeD)) discard;
        #ifdef IMP_LOW
        vec4 tex = texture2D(uAtlas, vFrT < 0.5 ? vImpUv : vImpUv2);   // Low: nearest baked view (half the lookups)
        #else
        vec4 tex = mix(texture2D(uAtlas, vImpUv), texture2D(uAtlas, vImpUv2), vFrT);
        #endif
        tex.a = clamp(tex.a * 1.25, 0.0, 1.0);
        float hb = floor(vHue) / 100.0, ht2 = fract(vHue);
        diffuseColor *= vec4(tex.rgb * hb * 1.08 * vec3(1.04 - ht2*0.14, 1.0, 0.86 + ht2*0.2) * uSpTint[int(vSp + 0.5)], tex.a);`);
    if (!depth) sh.fragmentShader = sh.fragmentShader.replace('#include <opaque_fragment>', TRANSLUCENT.replace('* 1.4;', '* 0.45;'))
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        {
          #ifdef IMP_LOW
          vec3 bn = normalize(texture2D(uNAtlas, vFrT < 0.5 ? vImpUv : vImpUv2).xyz * 2.0 - 1.0 + vec3(0.0, 0.0, 0.35));
          #else
          vec3 bn = normalize(mix(texture2D(uNAtlas, vImpUv).xyz, texture2D(uNAtlas, vImpUv2).xyz, vFrT) * 2.0 - 1.0 + vec3(0.0, 0.0, 0.35));
          #endif
          vec3 nw = normalize(vRgt * bn.x + vec3(0.0, 1.0, 0.0) * bn.y + vToC * bn.z);
          normal = normalize((viewMatrix * vec4(nw, 0.0)).xyz); }`);
  };
  const mat = new THREE.MeshStandardMaterial({ map: atlas.tex, alphaTest: 0.5, roughness: 0.9 });
  if (keep < 1) { mat.defines = { IMP_LOW: '' }; }
  mat.onBeforeCompile = (sh) => patch(sh, false); mat.customProgramCacheKey = () => 'imp|color';
  const dmat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: atlas.tex, alphaTest: 0.5 });
  dmat.defines = { IMP_DEPTH: '' };
  dmat.onBeforeCompile = (sh) => patch(sh, true); dmat.customProgramCacheKey = () => 'imp|depth';
  const group = new THREE.Group(), TILE = 500, tiles = new Map();
  for (const t of trees) { const k = Math.floor((t.x + HALF) / TILE) + '|' + Math.floor((t.z + HALF) / TILE); if (!tiles.has(k)) tiles.set(k, []); tiles.get(k).push(t); }
  for (const arr of tiles.values()) {
    const mesh = new THREE.Mesh(impGeo(base, atlas, arr), mat);
    mesh.customDepthMaterial = dmat;
    mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.userData.impU = U; mesh.userData.impDepth = dmat;
    group.add(mesh);
  }
  group.userData.impU = U;
  return group;
}

// prickly pear: clusters of flattened pads
function pricklyPear(seed, low) {
  const r = mulberry32(seed), parts = [];
  const pad = (x, y, z, ry, rz, s) => {
    const g = new THREE.SphereGeometry(1, 7, 4);   // (the 5x3 Low version looked like green blobs; culling already removed the real cost) g.scale(0.17 * s, 0.22 * s, 0.035 * s);
    g.rotateZ(rz); g.rotateY(ry); g.translate(x, y, z); return g;
  };
  const stack = (x, y, z, depth, ry) => {
    if (depth > 2) return;
    const s = 1 - depth * 0.12, rz = (r() - 0.5) * 0.8;
    parts.push(pad(x, y + 0.2 * s, z, ry, rz, s));
    const kids = 1 + Math.floor(r() * 2.2);
    for (let k = 0; k < kids; k++) stack(x + Math.sin(rz) * -0.2 + (r() - 0.5) * 0.12, y + 0.36 * s, z + (r() - 0.5) * 0.12, depth + 1, ry + (r() - 0.5) * 1.6);
  };
  const n = 3 + Math.floor(r() * 4);
  for (let i = 0; i < n; i++) stack((r() - 0.5) * 0.9, 0, (r() - 0.5) * 0.9, 0, r() * 6.28);
  const merged = new THREE.BufferGeometry();
  const pos = [], nor = [];
  for (const g of parts) { const ng = g.toNonIndexed(); pos.push(...ng.attributes.position.array); nor.push(...ng.attributes.normal.array); }
  merged.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  merged.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return merged;
}

export async function buildForest(uniforms, T, nearR = 150, renderer, impFrac = 1, midR = 120, maxTrees = 680000) {
  FADE.uNearR.value = nearR; FADE.uMidR.value = midR;
  // ----- detailed species meshes
  const detail = SPECIES.map((sp) => {
    const t = new Tree();
    t.loadPreset(sp.preset);
    t.options.seed = sp.seed;
    // fewer radial segments on twigs (they're a few pixels wide even up close)
    { const g = t.options.branch.segments; g[0] = Math.min(g[0], 7); g[1] = Math.min(g[1], 5); g[2] = Math.min(g[2], 3); g[3] = Math.min(g[3], 3);
      const ch = t.options.branch.children, L = t.options.branch.levels; if (L >= 3 && ch[L - 1]) ch[L - 1] = Math.max(2, Math.round(ch[L - 1] * 0.6));
      const sc = t.options.branch.sections; for (const k of [0, 1, 2, 3]) if (sc[k]) sc[k] = Math.max(3, Math.round(sc[k] * (k === 0 ? 0.7 : 0.45))); }
    t.options.leaves.size *= sp.leafScale;
    t.options.leaves.count = Math.max(1, Math.round(t.options.leaves.count * sp.leafCount));
    t.generate();
    const bGeo = t.branchesMesh.geometry, lGeo = t.leavesMesh.geometry;
    leafNormals(lGeo);
    const lm = t.leavesMesh.material;
    const bt = T[sp.bk], rep = (x) => { const c = x.clone(); c.repeat.set(1, 6); c.needsUpdate = true; return c; };
    const barkMap = rep(bt.alb);
    const barkMat = new THREE.MeshStandardMaterial({ map: barkMap, normalMap: rep(bt.nrm), roughness: 0.95 });
    const leafMat = new THREE.MeshStandardMaterial({ map: lm.map, color: sp.tint, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.85 });
    windHook(barkMat, uniforms, 0.35, false, 0);
    windHook(leafMat, uniforms, 0.35, true, 0);
    const barkMid = barkMat.clone(), leafMid = leafMat.clone();
    windHook(barkMid, uniforms, 0.35, false, 1);
    windHook(leafMid, uniforms, 0.35, true, 1);
    const CAP = 2400;
    const bi = new THREE.InstancedMesh(bGeo, barkMat, CAP), li = new THREE.InstancedMesh(lGeo, leafMat, CAP);
    // mid-distance version: same tree, fewer but larger leaf cards
    const t2 = new Tree(); t2.loadPreset(sp.preset); t2.options.seed = sp.seed;
    t2.options.leaves.size *= sp.leafScale * 1.6;
    t2.options.leaves.count = Math.max(1, Math.round(t2.options.leaves.count * sp.leafCount * 0.26));
    t2.generate(); leafNormals(t2.leavesMesh.geometry);
    const CAP2 = 6000;
    // mid distance (beyond ~120 m): leaves hide the limbs, so only the trunk is drawn
    const t3 = new Tree(); t3.loadPreset(sp.preset); t3.options.seed = sp.seed; t3.options.branch.levels = 0;
    { const g = t3.options.branch.segments; g[0] = Math.min(g[0], 5); }
    t3.options.leaves.count = 0; t3.generate();
    const bm = new THREE.InstancedMesh(t3.branchesMesh.geometry, barkMid, CAP2), lmid = new THREE.InstancedMesh(t2.leavesMesh.geometry, leafMid, CAP2);
    for (const m of [bi, li, bm, lmid]) { m.count = 0; m.castShadow = true; m.receiveShadow = true; m.frustumCulled = false; m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); }
    bm.castShadow = false; lmid.castShadow = false;
    li.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3);
    lmid.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP2 * 3), 3);
    return { sp, bi, li, bm, lmid, barkMap };
  });

  // ----- ecological placement: oak mottes on flats, cedar brakes on slopes, shrubs at edges, mowed right-of-way
  const trees = [], cacti = [];
  const BK = 50, NB = Math.ceil((2 * HALF) / BK), buckets = new Map();
  const pick = (w) => { let u = rnd() * w.reduce((a, b) => a + b, 0); for (let i = 0; i < w.length; i++) { u -= w[i]; if (u <= 0) return i; } return w.length - 1; };
  const MAXT = maxTrees;
  for (let i = 0; i < 4000000 && trees.length < MAXT; i++) {
    const x = (rnd() * 2 - 1) * (HALF - 20), z = (rnd() * 2 - 1) * (HALF - 20);
    const d = distAt(x, z);
    if (d < 10) continue;
    const ix = Math.round((x + HALF) / CELL), iz = Math.round((z + HALF) / CELL);
    const rock = ROCK[iz * RES + ix] || 0;
    if (rock > 0.55) continue;
    const slope = Math.hypot(heightAt(x + 3, z) - heightAt(x - 3, z), heightAt(x, z + 3) - heightAt(x, z - 3)) / 6;
    const g = groveDensity(x, z);
    const brake = smooth(0.04, 0.22, slope) * smooth(-0.6, 0.25, n2(x / 300 + 4, z / 300));   // cedar-oak brakes cloak the slopes
    const row = smooth(10, 16, d);                       // mowed right-of-way stays open
    // open pasture: shrubs come in thickets (fence lines, draws, motte edges), not evenly sprinkled
    const thicket = smooth(0.62, 0.82, n2(x / 45 + 9, z / 45 - 3) * 0.5 + 0.5) * 0.35 + smooth(0.12, 0.35, g) * (1 - smooth(0.5, 0.8, g)) * 0.25;
    const wood = smooth(0.35, 0.75, n2(x / 520 - 7, z / 520 + 2) * 0.5 + 0.5) * 0.3;   // broad wooded tracts vs open range
    const p = Math.min(0.95, (0.008 + thicket + wood + g * 0.95 + brake * 1.1) * row);
    if (rnd() > p) continue;
    // species by ecology
    const w = [g * 1.3 * (1 - brake), g * 0.7 * (1 - brake), 0.35 + brake * 1.4, 0.45 + brake * 1.8, 0.4 + (1 - g) * 0.6, 0.3 + (1 - g) * 0.6];
    const si = pick(w);
    const s = (rnd() < 0.2 ? 0.45 : 0.7) + rnd() * 0.6;
    const t = { x, y: (d < 45 ? surfaceAt(x, z) : heightAt(x, z)) - 0.2, z, s, rot: rnd() * 6.283, si, hue: 0.8 + rnd() * 0.35, tint: rnd() };
    trees.push(t);
    const key = Math.floor((z + HALF) / BK) * NB + Math.floor((x + HALF) / BK);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(t);
    // prickly pear in open, rocky, dry spots
    if (g < 0.4 && d < 70 && cacti.length < 2500 && rnd() < 0.5) {
      const cx = x + (rnd() - 0.5) * 12, cz = z + (rnd() - 0.5) * 12;
      if (distAt(cx, cz) > 8) cacti.push([cx, surfaceAt(cx, cz) - 0.05, cz, 0.7 + rnd() * 0.7, rnd() * 6.28]);
    }
  }

  const group = new THREE.Group();
  const lod = { center: { value: new THREE.Vector3(1e9, 0, 1e9) }, near: { value: midR } };
  // leaf textures load asynchronously inside ez-tree: wait before baking
  await Promise.all(detail.map((d) => new Promise((res) => {
    const t0 = performance.now();
    const ok = () => { const m = d.li.material.map && d.li.material.map.image; return m && m.complete !== false && m.width > 0; };
    if (ok()) return res();
    const iv = setInterval(() => { if (ok() || performance.now() - t0 > 8000) { clearInterval(iv); res(); } }, 40);
  })));
  const atlas = bakeAtlas(renderer, detail);
  const imp = buildImpostors(atlas, trees, lod, 3200, impFrac);
  group.add(imp);
  for (const d of detail) group.add(d.bi, d.li, d.bm, d.lmid);

  // cacti (near only)
  const low = impFrac < 1, ppGeos = [pricklyPear(1, low), pricklyPear(2, low), pricklyPear(3, low)];
  const ppMat = new THREE.MeshStandardMaterial({ color: 0x5f7a46, roughness: 0.7 });
  ppMat.customProgramCacheKey = () => 'pricklypear';
  ppMat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
      #ifdef USE_INSTANCING
        if (distance((modelMatrix*instanceMatrix[3]).xyz, cameraPosition) > 160.0) transformed *= 0.0;
      #endif`);
  };
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  const ppTiles = new Map(), cullables = [];
  cacti.forEach((c, i) => { const key = (i % 3) + '|' + Math.floor((c[0] + HALF) / 100) + '|' + Math.floor((c[2] + HALF) / 100); if (!ppTiles.has(key)) ppTiles.set(key, []); ppTiles.get(key).push(c); });
  for (const [key, arr] of ppTiles) {
    const im = new THREE.InstancedMesh(ppGeos[+key.split('|')[0]], ppMat, arr.length);
    arr.forEach((c, k) => { q.setFromAxisAngle(up, c[4]); m4.compose(new THREE.Vector3(c[0], c[1], c[2]), q, new THREE.Vector3(c[3], c[3], c[3])); im.setMatrixAt(k, m4); });
    im.castShadow = true; im.receiveShadow = true; im.computeBoundingSphere();
    im.userData.cull = 165; cullables.push(im);   // shader hides them past 160 m: don't submit those tiles at all
    group.add(im);
  }

  // ----- per-frame LOD refresh for detailed trees
  const tmpV = new THREE.Vector3(), sc = new THREE.Vector3();
  const frustum = new THREE.Frustum(), pv = new THREE.Matrix4(), sph = new THREE.Sphere(), lastDir = new THREE.Vector3(), dirNow = new THREE.Vector3();
  let camObj = null;
  function update(cam, force, cameraObj) {
    if (cameraObj) camObj = cameraObj;
    const cx = cam.x, cz = cam.z;
    if (camObj) camObj.getWorldDirection(dirNow);
    const turned = camObj && dirNow.angleTo(lastDir) > 0.06;
    if (!force && !turned && Math.hypot(cx - lod.center.value.x, cz - lod.center.value.z) < 2.5) return;
    lod.center.value.set(cx, 0, cz); lastDir.copy(dirNow);
    let useFr = false;
    if (camObj) {
      // widen the view a little so trees are ready before they turn into view
      const c2 = camObj.clone(); c2.fov = Math.min(150, camObj.fov * 1.3); c2.aspect = camObj.aspect * 1.1; c2.updateProjectionMatrix(); c2.updateMatrixWorld();
      pv.multiplyMatrices(c2.projectionMatrix, c2.matrixWorldInverse); frustum.setFromProjectionMatrix(pv); useFr = true;
    }
    const nR = FADE.uNearR.value, mR = FADE.uMidR.value;
    const BAND = FADE.uBand.value + 5, R = mR + BAND, R2 = R * R, NF2 = (nR + BAND) ** 2, NM2 = Math.max(0, nR - 5) ** 2;
    for (const d of detail) d.bi.count = d.li.count = d.bm.count = d.lmid.count = 0;
    const b0x = Math.floor((cx - R + HALF) / BK), b1x = Math.floor((cx + R + HALF) / BK);
    const b0z = Math.floor((cz - R + HALF) / BK), b1z = Math.floor((cz + R + HALF) / BK);
    for (let bz = b0z; bz <= b1z; bz++) for (let bx = b0x; bx <= b1x; bx++) {
      const arr = buckets.get(bz * NB + bx); if (!arr) continue;
      for (const t of arr) {
        const dx = t.x - cx, dz = t.z - cz; if (dx * dx + dz * dz >= R2) continue;
        const D = detail[t.si], dd = dx * dx + dz * dz;
        if (useFr && dd > 400) { sph.center.set(t.x, t.y + 3, t.z); sph.radius = 9; if (!frustum.intersectsSphere(sph)) continue; }
        q.setFromAxisAngle(up, t.rot);
        m4.compose(tmpV.set(t.x, t.y, t.z), q, sc.set(D.sp.sxz * t.s, D.sp.sy * t.s, D.sp.sxz * t.s));
        for (const full of [true, false]) {
          if (full ? dd >= NF2 : dd < NM2) continue;          // overlap bands: shader dithers between levels
          const B = full ? D.bi : D.bm, L = full ? D.li : D.lmid;
          if (B.count >= (full ? 2400 : 6000)) continue;
          B.setMatrixAt(B.count, m4); L.setMatrixAt(L.count, m4);
          L.instanceColor.setXYZ(L.count, t.hue * (1.04 - t.tint * 0.14), t.hue, t.hue * (0.86 + t.tint * 0.2));
          B.count++; L.count++;
        }
      }
    }
    window.__lodCounts = detail.map((d) => [d.sp.name, d.bi.count, d.bm.count]);
    for (const d of detail) { for (const m of [d.bi, d.li, d.bm, d.lmid]) m.instanceMatrix.needsUpdate = true; d.li.instanceColor.needsUpdate = d.lmid.instanceColor.needsUpdate = true; }
  }
  window.__atlas = atlas;
  // seasons: deciduous shin oak colours up and drops leaves; live oaks freshen in spring
  function setSeason(S) {
    const want = [S.oak, S.oak, null, null, S.shin, null];
    let impU = null; group.traverse((o) => { if (o.userData.impU) impU = o.userData.impU; });
    detail.forEach((d, i) => {
      const base = new THREE.Color(d.sp.tint), c = want[i] != null ? new THREE.Color(want[i]) : base.clone();
      d.li.material.color.copy(c); d.lmid.material.color.copy(c);
      if (impU) impU.uSpTint.value[i].setRGB(c.r / base.r, c.g / base.g, c.b / base.b);
    });
  }
  return { group, update, setSeason, count: trees.length, cacti: cacti.length, cullables };
}
