import * as THREE from 'three';
import { AP, attachAtmosphere } from './atmosphere.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { N8AOPass } from 'n8ao';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { TAAPass } from './taa.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { road, roadAt, heightAt, initWorld, buildFields, buildTerrain, buildFarTerrain, buildFieldTextures, buildRoadMesh, buildCorridor, groundMaterial, LANE, DS, surfaceAt } from './world.js';
import { buildForest, FADE } from './trees.js';
import { buildRocks } from './rocks.js';
import { loadTextures } from './tex.js';
import { buildGrass, buildRoadside } from './scenery.js';
import { makeSky, sunDirection } from './sky.js';
import { SkyLUT, skyLighting } from './skymodel.js';
import { buildCliffs } from './cliffs.js';
import { Weather, ENV, SEASONS, seasonForDate, makeRain } from './weather.js';
import { Sound } from './audio.js';
import { createTraffic } from './traffic.js';
import { planRanches, buildRanch, buildAnimals } from './ranch.js';
import { buildCar } from './car.js';
import { loadCar, CARS } from './carmodel.js';
import { createProfiler } from './profiler.js';
import { loadRoute, ROUTES } from './routeload.js';
import { planNetwork, carveTerrain, roadY, alignRouteLanes, raiseMedians, medianAt, refineLanesFromPaint, settleLanes } from './network.js';
import { keepMinor, buildPavementArea, areaTester } from './pavement.js';
import { setTown, TOWN, D as GD, RES as GRES, CELL as GCELL, HALF as GHALF } from './world.js';
import { buildTown, buildControls, createCrossTraffic } from './town.js';
import { FINAL_FRAG } from './finalfrag.glsl.js';

const $ = (id) => document.getElementById(id);
let ROUTE = 'loop';
try { ROUTE = localStorage.getItem('hcr-route') || 'loop'; } catch (e) {}
if (ROUTE === 'jc') ROUTE = 'johnson-city';
if (location.hash.includes('jc')) ROUTE = 'johnson-city';
if (location.hash.includes('prosper')) ROUTE = 'prosper-teel';
Object.assign(AP, { uWet: ENV.uWet, uGrassTint: ENV.uGrassTint, uGreen: ENV.uGreen, uOvercast: ENV.uOvercast });
let QUALITY = 'auto', AA = 'taa';
try { AA = localStorage.getItem('hcr-aa') || 'taa'; } catch (e) {}
try { QUALITY = localStorage.getItem('hcr-quality') || 'auto'; } catch (e) {}
const probe = document.createElement('canvas').getContext('webgl2');
const gpuInfo = (() => { try { const x = probe.getExtension('WEBGL_debug_renderer_info'); return x ? probe.getParameter(x.UNMASKED_RENDERER_WEBGL) : ''; } catch (e) { return ''; } })();
const LOW = (QUALITY === 'high' || location.hash === '#high') ? false : QUALITY === 'low' || (QUALITY === 'auto' && /intel|iris|uhd|mali|adreno|apple m1|swiftshader|llvmpipe|radeon\(tm\) graphics|radeon graphics|vega \d/i.test(gpuInfo) === true && !/apple m[2-9]/i.test(gpuInfo));
AP.uCheap.value = LOW ? 1 : 0;
const tick = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
const status = (t) => { $('loadmsg').textContent = t; };

// ---------- renderer ----------
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
const MAX_PR = Math.min(window.devicePixelRatio, LOW ? 1.0 : 1.5);
let LOW_SCALE = 0.8;   // Low: render below window resolution (TAA cleans it up); auto-tuned down if still slow
// render resolution: 'auto' follows the window (x device pixel ratio); '1080'/'1440' render that many lines
// no matter how big the window or embedded panel is
let RES = 'auto';
try { RES = localStorage.getItem('hcr-res') || 'auto'; } catch (e) {}
let PR_MUL = 1;   // profiler test hook
const pixelRatioFor = () => PR_MUL * (RES === 'auto' ? MAX_PR * (LOW ? LOW_SCALE : 1) : Math.min(3, Math.max(0.5, (+RES) / innerHeight)));
renderer.setPixelRatio(pixelRatioFor());
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.95;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
$('stage').appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.3, 45000);
scene.fog = new THREE.FogExp2(0xaabbcc, 0.00019);

const uniforms = {
  uTime: { value: 0 }, uCenter: { value: new THREE.Vector2() },
  uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uSunCol: { value: new THREE.Color(1, 1, 1) },
  uHRT: { value: null }, uHM: { value: new THREE.Matrix4() }, uRef: { value: 0 }, uFwd: { value: new THREE.Vector2(0, 1) },
  uGust: ENV.uGust,
};
// exact ground height under the grass: top-down render of the ground meshes around the camera
const HRT_SIZE = 768, HRT_EXT = 75;
const hrt = new THREE.WebGLRenderTarget(HRT_SIZE, HRT_SIZE, { type: THREE.HalfFloatType, depthBuffer: true });
uniforms.uHRT.value = hrt.texture;
const hcam = new THREE.OrthographicCamera(-HRT_EXT, HRT_EXT, HRT_EXT, -HRT_EXT, 1, 4000);
hcam.up.set(0, 0, -1); hcam.layers.set(2);
const hmat = new THREE.ShaderMaterial({ uniforms: { uRef: uniforms.uRef }, side: THREE.DoubleSide,
  vertexShader: 'varying float vY; void main(){ vec4 w = modelMatrix * vec4(position,1.0); vY = w.y; gl_Position = projectionMatrix * viewMatrix * w; }',
  fragmentShader: 'uniform float uRef; varying float vY; void main(){ gl_FragColor = vec4(vY - uRef, 0.0, 0.0, 1.0); }' });
let hCenter = new THREE.Vector2(1e9, 1e9);
function updateHeightRT(force) {
  const f = uniforms.uFwd.value;
  const cx = Math.round(camera.position.x / 4) * 4, cz = Math.round(camera.position.z / 4) * 4;
  if (!force && Math.hypot(cx - hCenter.x, cz - hCenter.y) < 12) return;
  hCenter.set(cx, cz);
  prof.mark('heightmap');
  uniforms.uRef.value = heightAt(cx, cz);
  hcam.position.set(cx, uniforms.uRef.value + 1500, cz); hcam.lookAt(cx, 0, cz); hcam.updateMatrixWorld(); hcam.updateProjectionMatrix();
  uniforms.uHM.value.multiplyMatrices(hcam.projectionMatrix, hcam.matrixWorldInverse);
  const prevOv = scene.overrideMaterial, prevFog = scene.fog, prevBg = scene.background, cc = renderer.getClearColor(new THREE.Color()), ca = renderer.getClearAlpha();
  scene.overrideMaterial = hmat; scene.fog = null;
  renderer.setRenderTarget(hrt); renderer.setClearColor(0x000000, 0); renderer.clear(); renderer.render(scene, hcam);
  renderer.setRenderTarget(null); renderer.setClearColor(cc, ca);
  scene.overrideMaterial = prevOv; scene.fog = prevFog; scene.background = prevBg;
}

// ---------- lights ----------
const sun = new THREE.DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.mapSize.set(LOW ? 2048 : 4096, LOW ? 2048 : 4096);
const SR = LOW ? 110 : 120;   // Low: bigger map, but cached (redrawn only when the view has moved ~30 m)
Object.assign(sun.shadow.camera, { left: -SR, right: SR, top: SR, bottom: -SR, near: 1, far: 1400 });
sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.05; sun.shadow.radius = 2.0;
scene.add(sun, sun.target);
sun.shadow.camera.layers.set(0); sun.shadow.camera.layers.enable(6);   // wide cascade: layer 0 (no car)
// detail cascade: tight crisp shadow map for the car, props, rocks and cut faces near the car
const DETAIL = 5, NR = LOW ? 13 : 17;
const sunNear = new THREE.DirectionalLight(0x000000, 0);
sunNear.castShadow = true;   // Low: a small map holding only the moving vehicles, redrawn every frame
sunNear.shadow.mapSize.set(LOW ? 1024 : 2048, LOW ? 1024 : 2048);
Object.assign(sunNear.shadow.camera, { left: -NR, right: NR, top: NR, bottom: -NR, near: 1, far: 1400 });
sunNear.shadow.bias = -0.0002; sunNear.shadow.normalBias = 0.025; sunNear.shadow.radius = 1.5;
sunNear.shadow.camera.layers.set(LOW ? 9 : DETAIL);
scene.add(sunNear, sunNear.target);
camera.layers.enable(DETAIL);
// far cascade: hills and all trees (as impostors) out to ~800 m, so distant slopes get tree shadows too
const FAR = 7, FR = LOW ? 600 : 800;
const sunFar = new THREE.DirectionalLight(0x000000, 0);
sunFar.castShadow = !LOW;
sunFar.shadow.mapSize.set(LOW ? 1024 : 2048, LOW ? 1024 : 2048);
Object.assign(sunFar.shadow.camera, { left: -FR, right: FR, top: FR, bottom: -FR, near: 1, far: 4000 });
sunFar.shadow.bias = -0.0008; sunFar.shadow.normalBias = 0.6; sunFar.shadow.radius = 1.5;
sunFar.shadow.camera.layers.set(FAR);
scene.add(sunFar, sunFar.target);
sun.shadow.autoUpdate = false; sunFar.shadow.autoUpdate = false;
const hemi = new THREE.HemisphereLight(0x000000, 0x6a5a3c, 1.0);   // ground bounce only; the sky comes from the environment
scene.add(hemi);

// ---------- sky + env ----------
const lut = new SkyLUT(renderer);
AP.uSkyLUT.value = lut.rt.texture;
const sky = makeSky(uniforms, lut);
scene.add(sky);
const skyScene = new THREE.Scene();
const skyForEnv = makeSky(uniforms, lut, { env: true }); skyScene.add(skyForEnv);
sky.material.uniforms.uCloud = AP.uCloudCov; skyForEnv.material.uniforms.uCloud = AP.uCloudCov;   // one cloud cover for sky + ground shadows
const pmrem = new THREE.PMREMGenerator(renderer);
let envRT = null;
function refreshEnv() {
  const old = envRT;
  envRT = pmrem.fromScene(skyScene, 0, 1, 40000);
  scene.environment = envRT.texture;
  if (old) old.dispose();
}

// ---------- car ----------
const car = buildCar();   // placeholder until the real model loads
scene.add(car.car);
car.car.traverse((o) => { o.layers.set(5); if (o.renderOrder !== 1) o.layers.enable(8); });   // car: detail shadow cascade only (8 = TAA motion mask)
let CAR_KEY = 'suv';
try { CAR_KEY = localStorage.getItem('hcr-car') || 'suv'; } catch (e) {}
if (!CARS[CAR_KEY]) CAR_KEY = 'suv';
async function swapCar(key) {
  const m = await loadCar(key, { simplify: LOW ? 0.3 : 0, merge: LOW });
  const old = car.car, pos = old.position.clone(), q = old.quaternion.clone();
  scene.remove(old);
  for (const k of ['update', 'setLights', 'eye', 'head', 'tail']) delete car[k];
  Object.assign(car, m);
  m.car.position.copy(pos); m.car.quaternion.copy(q);
  m.car.traverse((o) => { o.layers.set(5); if (o.renderOrder !== 1) o.layers.enable(8); if (LOW) o.layers.enable(9); });
  scene.add(m.car);
  attachAtmosphere(m.car);
  CAR_KEY = key; carInWide = false;
  updateCredits();
  if ($('carsel')) for (const b of $('carsel').children) b.classList.toggle('on', b.dataset.k === key);
  lastNl = -1;
}
let lastNl = -1;
function updateCredits() {
  const list = [car.spec ? 'Car: ' + car.spec.credit : '', ...(traffic ? traffic.credits().filter((c) => !car.spec || c !== car.spec.credit) : []), ...(animals ? animals.credits : [])].filter(Boolean);
  $('credit').textContent = (TOWN.on ? (TOWN.data.credits || ['Map data © OpenStreetMap contributors']).join(' · ') + ' · ' : '') + (car.spec ? 'Car: ' + car.spec.credit.split(' (')[0] : '') + ' · all model credits in the panel';
  if ($('credits')) $('credits').innerHTML = '<b>3D models</b> (Sketchfab): ' + list.map((c) => c.replace(/^Car: /, '')).join(' · ');
}

// ---------- post ----------
const rt = new THREE.WebGLRenderTarget(innerWidth, innerHeight, { type: THREE.HalfFloatType, samples: LOW ? 0 : 4 });
const composer = new EffectComposer(renderer, rt);
composer.setPixelRatio(renderer.getPixelRatio());
const ao = new N8AOPass(scene, camera, innerWidth, innerHeight);
ao.configuration.aoRadius = 1.6; ao.configuration.distanceFalloff = 1.0; ao.configuration.intensity = 1.3;
ao.configuration.gammaCorrection = false;
ao.setQualityMode(LOW ? 'Performance' : 'Low');
if (LOW) { ao.configuration.aoSamples = 6; ao.configuration.denoiseSamples = 2; }
ao.configuration.halfRes = true;
if (!window.__aoTransp) ao.configuration.transparencyAware = false;   // N8AO otherwise re-walks and re-renders the scene twice a frame for glass/sprites
composer.addPass(ao);
const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.16, 0.5, 1.6);
const taa = new TAAPass(camera, () => ao.beautyRenderTarget.depthTexture);   // also clamps NaNs / fireflies on its input
composer.addPass(taa);
taa.setDynamic(scene, () => [car.car, ...(traffic ? traffic.roots() : []), ...(crossT ? crossT.roots() : [])], 8);
let traffic = null;
composer.addPass(bloom);
if (LOW) bloom.enabled = false;
const smaa = new SMAAPass();
// one final full-screen pass: lens (sun flare, windshield dust + raindrops) + tone mapping + grade + sharpen + grain
// (was 5 separate passes; each full-screen pass costs ~2 ms at 1440p on integrated graphics)
const final = new OutputPass();
final.material.fragmentShader = FINAL_FRAG;
Object.assign(final.uniforms, { tDepth: { value: null }, uNear: { value: 0.06 }, uFar: { value: 45000 }, uSun: { value: new THREE.Vector2(-9, -9) }, uSunOn: { value: 0 }, uAspect: { value: 1 }, uHood: { value: 0 }, uRain: { value: 0 }, uTime: { value: 0 },
  uSharp: { value: 0 }, uRes: { value: new THREE.Vector2(innerWidth * renderer.getPixelRatio(), innerHeight * renderer.getPixelRatio()) } });
{ // when TAA hands its result over directly (no copy pass), read it from there
  const orig = final._fsQuad.render.bind(final._fsQuad);
  final._fsQuad.render = (r) => { if (taa.enabled && taa.direct) final.uniforms.tDiffuse.value = taa.outTex; orig(r); };
}
composer.addPass(final);
composer.addPass(smaa);
const lens = final, grade = final;
taa.enabled = AA === 'taa'; smaa.enabled = AA !== 'taa';
FADE.uTemporal.value = AA === 'taa' ? 1 : 0;
FADE.uBand.value = 16;
if (AA !== 'taa') FADE.uBand.value = 4;
final.uniforms.uSharp.value = AA === 'taa' ? 0.3 : 0.0;
const prof = createProfiler(renderer, () => ({ gpu: gpuInfo, mode: LOW ? 'Low' : 'High', w: inSize()[0], h: inSize()[1], res: (RES === 'auto' ? 'window' : RES + 'p') + (UPSCALE() ? `, upscaled to ${renderer.domElement.width}x${renderer.domElement.height}` : '') }));
window.__prof = prof;
{ const names = ['scene', 'taa', 'bloom', 'final (lens+grade)', 'smaa'];
  composer.passes.forEach((p, i) => prof.wrap(p, names[i] || 'pass' + i));
  // N8AO renders the scene first, then the AO: split the two
  const rr = renderer.render.bind(renderer);
  renderer.render = (s, c) => { rr(s, c); if (s === scene && prof.label === 'scene') prof.mark('ao'); };
}

// ---------- time of day ----------
const LAT = 30.3, LON = -new Date().getTimezoneOffset() / 4 - 7.7;
const tod = { live: true, hours: 17.5 };
function currentDate() {
  if (tod.live) return new Date();
  const d = new Date(); d.setHours(0, 0, 0, 0); return new Date(d.getTime() + tod.hours * 3600e3);
}
function hourForElev(target, afternoon) {
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  let best = 12, bestErr = 1e9;
  for (let m = afternoon ? 720 : 0; m < (afternoon ? 1440 : 720); m += 3) {
    const e = Math.asin(sunDirection(new Date(d0.getTime() + m * 60e3), LAT, LON).y) * 180 / Math.PI;
    const err = Math.abs(e - target);
    if (err < bestErr) { bestErr = err; best = m / 60; }
  }
  return best;
}
let lastEnvSun = new THREE.Vector3(), lastEnvT = -99, night = 0, lastEnvOvc = 0, lastElev = 30, lastKx = 1;
const weather = new Weather(), sound = new Sound();
let rain = null, ranch = null, animals = null, gFlowers = null, SEASON = 'auto';
const SUN_E = 5.0, SKY_GAIN = 1.6;
const nightCol = new THREE.Color(), lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
let expo = -1;
function updateSky(t, snap) {
  prof.mark('sky (4x/sec)');
  const date = currentDate();
  const sd = sunDirection(date, LAT, LON);
  const elev = Math.asin(sd.y) * 180 / Math.PI;
  night = 1 - THREE.MathUtils.smoothstep(elev, -12, -3);
  uniforms.uSunDir.value.copy(sd);
  const L = skyLighting(sd);
  // night sky floor (airglow + moonlit sky)
  nightCol.setRGB(0.0009, 0.0014, 0.0032).multiplyScalar(night);
  lut.update(sd, SUN_E * SKY_GAIN, nightCol);
  const su = sky.material.uniforms;
  const sT = L.sunGround, sMax = Math.max(...sT, 1e-6);
  su.uSunC.value.setRGB(sT[0] * SUN_E, sT[1] * SUN_E, sT[2] * SUN_E);
  su.uCloudSun.value.setRGB(...L.sunCloud.map((v) => v * SUN_E));
  su.uCloudAmb.value.setRGB(...L.irr.map((v) => (v / Math.PI) * SUN_E * SKY_GAIN * 1.15)).add(nightCol);
  su.uNight.value = night;
  // ground seen below the horizon: hazy dull ground tone lit by the sky + sun
  const Etot = [0, 1, 2].map((k) => SUN_E * (sT[k] * Math.max(sd.y, 0) + L.irr[k] * SKY_GAIN));
  su.uGround.value.setRGB(Etot[0] * 0.05 + nightCol.r, Etot[1] * 0.045 + nightCol.g, Etot[2] * 0.035 + nightCol.b);
  su.uOvercast.value = ENV.uOvercast.value;
  for (const k of ['uSunC', 'uCloudSun', 'uCloudAmb', 'uGround', 'uNight', 'uOvercast']) skyForEnv.material.uniforms[k].value = su[k].value;
  // light: sun by day, moon by night
  const moonDir = new THREE.Vector3(-sd.x, 0.55, -sd.z).normalize();
  const sunI = SUN_E * sMax;
  const useMoon = sunI < 0.01 && night > 0.3;
  const ldir = useMoon ? moonDir : sd.clone().setY(Math.max(sd.y, 0.02)).normalize();
  if (useMoon) sun.color.setRGB(0.45, 0.55, 0.9), sun.intensity = 0.06 * night;
  else sun.color.setRGB(sT[0] / sMax, sT[1] / sMax, sT[2] / sMax), sun.intensity = sunI;
  uniforms.uSunCol.value.copy(sun.color).multiplyScalar(sun.intensity * 0.35);
  AP.uApSun.value.copy(ldir); AP.uApSunDir.value.copy(sd);
  AP.uApSunCol.value.copy(sun.color).multiplyScalar(useMoon ? 0.05 : sun.intensity * 0.3);
  // haze: thicker in the low-sun hours, crisp at night
  const W = weather.cur;
  scene.fog.density = (0.00017 + 0.00011 * (1 - THREE.MathUtils.smoothstep(elev, 4, 30)) * (1 - night)) * (1 + W.fog * 9 + W.rain * 2.5 + W.ovc * 0.8);
  // ground bounce (dry grass / limestone albedo ~0.3, warm)
  hemi.groundColor.setRGB(Etot[0] * 0.30 * 0.42, Etot[1] * 0.24 * 0.42, Etot[2] * 0.16 * 0.42);
  hemi.groundColor.r += 0.002 * night; hemi.groundColor.g += 0.003 * night; hemi.groundColor.b += 0.006 * night;
  hemi.intensity = 1.0;
  scene.environmentIntensity = 1.0;
  // camera auto-exposure: compensates only partly, like a phone camera (dusk stays moody, noon isn't blown)
  // overcast: the sun's direct light is mostly blocked (the camera opens up to compensate)
  const sunLum = SUN_E * lum(sT) * Math.max(sd.y, 0);
  const E = lum(Etot) - sunLum * (0.6 * W.ovc + 0.4 * W.fog * (1 - W.ovc)) + 0.004 + (useMoon ? 0.01 : 0);
  if (rain) rain.material.uniforms.uLight.value.setRGB(1, 1, 1).multiplyScalar(Math.min(0.9, 0.12 + E * 0.25));
  const target = Math.min(18, 2.2 * Math.pow(E, -0.78));
  expo = (snap || expo < 0) ? target : expo + (target - expo) * 0.35;
  renderer.toneMappingExposure = expo;
  // night lights
  // (emissive things are specified for an exposure of ~1.8 and rescaled so they keep their look)
  const nl = 1 - THREE.MathUtils.smoothstep(elev, -3, 5), kx = Math.min(1, 1.8 / expo) * (1 - nl) + (1.8 / expo) * nl;
  car.spot.intensity = nl * 260 * kx;
  if (car.head) {
    car.head.color.setRGB(1.6 + nl * 5, 1.6 + nl * 5, 1.5 + nl * 4.6).multiplyScalar(kx);
    car.tail.color.setRGB(1.0 + nl * 4, 0.04 + nl * 0.1, 0.04 + nl * 0.1).multiplyScalar(kx);
  }
  if (car.setLights) car.setLights(nl * 8 * kx, (0.25 + nl * 3.5) * kx);
  if (roadside) {
    roadside.reflMat.color.setScalar((0.85 + nl * 3.5) * kx);
    roadside.lampMat.color.setRGB(0.25 + nl * 7, 0.2 + nl * 5.2, 0.12 + nl * 2.6).multiplyScalar(kx);
    // unlit wires: albedo x illuminance
    for (const [m, a] of roadside.lines) m.color.setRGB(a * Etot[0] / Math.PI, a * Etot[1] / Math.PI, a * Etot[2] / Math.PI);
  }
  if (ranch) ranch.dotMat.emissiveIntensity = nl * 1.2 * kx;
  if (traffic) traffic.setLights(nl * Math.min(1, kx * 1.4), nl * 0.9 * Math.min(1, kx * 1.4));
  updateShadow(ldir);
  if (sd.distanceTo(lastEnvSun) > 0.004 || t - lastEnvT > 6 || snap || Math.abs(W.ovc - lastEnvOvc) > 0.03) { refreshEnv(); lastEnvSun.copy(sd); lastEnvT = t; lastEnvOvc = W.ovc; }
  lastElev = elev; lastNl = nl; lastKx = kx;
  $('clock').textContent = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (tod.live) $('tod').value = date.getHours() + date.getMinutes() / 60;
}
const _r = new THREE.Vector3(), _u = new THREE.Vector3(), _c = new THREE.Vector3();
function snapLight(L, ldir, ext, center, ahead) {
  const texel = (2 * ext) / L.shadow.mapSize.x;
  _r.crossVectors(new THREE.Vector3(0, 1, 0), ldir).normalize();
  _u.crossVectors(ldir, _r);
  const p = center.clone().add(ahead);
  const cx = Math.floor(p.dot(_r) / texel) * texel, cy = Math.floor(p.dot(_u) / texel) * texel, cz = p.dot(ldir);
  _c.copy(_r).multiplyScalar(cx).addScaledVector(_u, cy).addScaledVector(ldir, cz);
  L.target.position.copy(_c);
  L.position.copy(_c).addScaledVector(ldir, L === sunFar ? 1800 : 600);
  L.target.updateMatrixWorld(); L.updateMatrixWorld();
}
let lastLdir = new THREE.Vector3(0, 1, 0);
let carInWide = false, shFrame = 0;
const lowShC = new THREE.Vector3(1e9, 0, 0), lowShL = new THREE.Vector3();
function updateShadow(ldir) {
  if (ldir) lastLdir.copy(ldir);
  // all cascades follow the camera (what you're looking at), not the car
  const look = new THREE.Vector3(); camera.getWorldDirection(look); look.y = 0;
  if (look.lengthSq() < 1e-6) look.set(1, 0, 0); look.normalize();
  shFrame++;
  const forceAll = !!ldir;
  // wide + far cascades only hold static things, so they can refresh less often (light only moves when it refreshes)
  if (TEST.noShadow) return;
  if (LOW) {
    const ahead = look.clone().multiplyScalar(SR * 0.5), c = camera.position.clone().add(ahead);
    const sunMoved = lastLdir.angleTo(lowShL) > 0.004;
    if (sunMoved || c.distanceTo(lowShC) > 28) { lowShC.copy(c); lowShL.copy(lastLdir); snapLight(sun, lastLdir, SR, camera.position, ahead); sun.shadow.needsUpdate = true; }
    snapLight(sunNear, lastLdir, NR, car.car.position, new THREE.Vector3());
    return;
  }
  if (forceAll || shFrame % (LOW ? 3 : 2) === 0 || (traffic && traffic.nearest(camera.position) < SR)) { snapLight(sun, lastLdir, SR, camera.position, look.clone().multiplyScalar(SR * 0.45)); sun.shadow.needsUpdate = true; }
  // detail cascade: just in front of the camera; in chase/hood views that's where the car is
  const dc = camera.position.clone().addScaledVector(look, NR * 0.65);
  const cp = car.car.position;
  const carNear = Math.abs(cp.x - dc.x) < NR - 3 && Math.abs(cp.z - dc.z) < NR - 3 && Math.abs(cp.y - dc.y) < 40;
  if (carNear && camera.position.distanceTo(cp) < 22) dc.lerp(cp, 0.5);   // keep the car well inside it
  snapLight(sunNear, lastLdir, NR, dc, new THREE.Vector3());
  // car far from the detail cascade (drone / roadside views): let the wide cascade shadow it instead
  const inside = !LOW && Math.abs(cp.x - dc.x) < NR - 3 && Math.abs(cp.z - dc.z) < NR - 3;
  if (inside === carInWide) { carInWide = !inside; car.car.traverse((o) => { if (carInWide) o.layers.enable(6); else o.layers.disable(6); }); }
  // far cascade: centred ahead of the camera
  if (!LOW && (forceAll || shFrame % 4 === 1)) { snapLight(sunFar, lastLdir, FR, camera.position, look.clone().multiplyScalar(FR * 0.55)); sunFar.shadow.needsUpdate = true; }
}

// ---------- drive + cameras ----------
let SPEED = 26.8; // m/s (60 mph); in town mode it follows the speed limit, corners, stop signs and signals
let carS = 640, odo = 0, locT = 0;
// where the car is in the real world (map routes): shown in the speed box, and a button opens Google Street View there
window.__loc = () => updateLocation();
function updateLocation() {
  const el = $('svlink'); if (!el) return;
  if (!TOWN.on || !TOWN.data || !TOWN.data.origin) { el.style.display = 'none'; return; }
  const [lat0, lon0] = TOWN.data.origin, sh = TOWN.data.shift || [0, 0];
  const p = car.car.position, x = p.x + sh[0], z = p.z + sh[1];
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180), lat = lat0 - z / 110540, lon = lon0 + x / kx;
  const f = new THREE.Vector3(0, 0, 1).applyQuaternion(car.car.quaternion);
  const hd = ((Math.atan2(f.x, -f.z) * 180 / Math.PI) + 360) % 360;
  el.style.display = '';
  el.href = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat.toFixed(6)},${lon.toFixed(6)}&heading=${Math.round(hd)}&pitch=0&fov=90`;
  const t = `${lat.toFixed(5)}, ${lon.toFixed(5)} · ${Math.round(carS)} m`;
  el.title = 'Open Google Street View here (' + t + ')';
  const lt = $('loc'); if (lt) lt.textContent = t;
}
let townC = null, crossT = null, VP = null;
const rs = {}, fwd = new THREE.Vector3(), up = new THREE.Vector3(), right = new THREE.Vector3(), basis = new THREE.Matrix4();
function townDrive(dt) {
  if (window.__hold) { SPEED = 0; return; }
  const m = Math.min(road.M - 1, Math.max(0, Math.floor(carS / DS)));
  let target = VP[m];
  for (const c of townC.controls) {
    const d = c.s - carS - 2.7;   // car front to the stop line
    if (d < -1.5 || d > 170) continue;
    if (c.type === 'stop') {
      if (c.cleared) continue;
      if (d < 1.2 && SPEED < 0.25) { c.wait = (c.wait || 0) + dt; if (c.wait > 2.3) c.cleared = true; }
      target = Math.min(target, Math.sqrt(2 * 2.3 * Math.max(0, d - 0.2)));
    } else {
      if (d < 0) continue;   // already past the line: keep going
      const st = c.app.state, canStop = d > SPEED * SPEED / (2 * 4.2);
      if (st === 'R' || (st === 'Y' && canStop)) target = Math.min(target, Math.sqrt(2 * 2.3 * Math.max(0, d - 0.2)));
    }
  }
  SPEED += Math.max(-4.8 * dt, Math.min(1.9 * dt, target - SPEED)); SPEED = Math.max(0, SPEED);
  if (carS > road.len - 4) {   // end of the map route: start the drive again
    carS = 0; for (const c of townC.controls) { c.cleared = false; c.wait = 0; }
    SPEED = 8; if (typeof taa !== 'undefined') taa.reset = true; townRestart = true;
  }
}
let townRestart = false;
function placeCar(dt) {
  if (townC && VP) townDrive(dt);
  carS += SPEED * dt; odo += SPEED * dt;
  roadAt(carS, rs);
  // point the car along its own path, not the road's: during a lane change it angles into the new lane
  const loA = roadAt(carS - 2.5, {}).lo, loB = roadAt(carS + 2.5, {}).lo, yaw = Math.atan((loB - loA) / 5), cy = Math.cos(yaw), sy = Math.sin(yaw);
  const htx = rs.tx * cy + rs.rx * sy, htz = rs.tz * cy + rs.rz * sy;
  fwd.set(htx, rs.grade, htz).normalize();
  right.set(-htz, 0, htx).normalize();
  up.crossVectors(right, fwd).normalize();
  const z = new THREE.Vector3().crossVectors(fwd, up);
  basis.makeBasis(fwd, up, z);
  car.car.quaternion.setFromRotationMatrix(basis);
  { const px = rs.x + rs.rx * rs.lo, pz = rs.z + rs.rz * rs.lo;
    car.car.position.set(px, TOWN.roadY ? TOWN.roadY(px, pz) + 0.1 : rs.y + 0.06, pz); }
  if (car.update) {
    const q2 = roadAt(carS + 6, {});
    const cr = rs.tz * q2.tx - rs.tx * q2.tz;                      // signed heading change over 6 m
    const kap = Math.asin(THREE.MathUtils.clamp(cr / (Math.hypot(rs.tx, rs.tz) * Math.hypot(q2.tx, q2.tz) || 1), -1, 1)) / 6;
    car.update(dt, SPEED, kap, (q2.grade - rs.grade) / 6 * 10);
  } else for (const w of car.wheels) w.rotation.z -= (SPEED * dt) / 0.37;
}

const cams = ['chase', 'hood', 'drone', 'roadside', 'cinematic'];
let camMode = 'chase', cineIdx = 0, cineT = 0, droneA = 0;
const camPos = new THREE.Vector3(), camLook = new THREE.Vector3(), roadCam = { s: -1, side: 1, p: new THREE.Vector3() };
function setRoadCam() {
  roadCam.s = carS + 140 + Math.random() * 80; roadCam.side *= -1;
  const q = roadAt(roadCam.s, {});
  const off = (7 + Math.random() * 3) * roadCam.side;
  const x = q.x + q.rx * off, z = q.z + q.rz * off;
  roadCam.p.set(x, heightAt(x, z) + 1.2 + Math.random() * 1.5, z);
}
function updateCamera(dt, snap) {
  let mode = camMode;
  if (mode === 'cinematic') {
    cineT += dt;
    const seq = ['chase', 'roadside', 'drone', 'hood', 'roadside'];
    if (cineT > 11) { cineT = 0; cineIdx = (cineIdx + 1) % seq.length; snap = true; if (seq[cineIdx] === 'roadside') setRoadCam(); }
    mode = seq[cineIdx];
  }
  const p = car.car.position;
  let tp, tl, k = 1 - Math.exp(-dt * 4.5);
  if (mode === 'chase') {
    const back = new THREE.Vector3(rs.tx, 0, rs.tz).normalize();
    tp = p.clone().addScaledVector(back, -8.8).add(new THREE.Vector3(0, 2.7, 0));
    tl = p.clone().addScaledVector(back, 6).add(new THREE.Vector3(0, 1.1, 0));
  } else if (mode === 'hood') {
    if (car.eye) { tp = p.clone().addScaledVector(fwd, car.eye.x).addScaledVector(up, car.eye.y).addScaledVector(right, car.eye.z); tl = tp.clone().addScaledVector(fwd, 30).addScaledVector(up, -0.4); }
    else { tp = p.clone().addScaledVector(fwd, 0.55).addScaledVector(up, 1.3); tl = p.clone().addScaledVector(fwd, 30).addScaledVector(up, 1.15); }
    k = 1;
  } else if (mode === 'top') {   // test view: straight down, north up
    const h = window.__topH || 110; tp = p.clone().add(new THREE.Vector3(0, h, 0.01)); tl = p.clone(); k = 1;
  } else if (mode === 'drone') {
    droneA += dt * 0.12;
    tp = p.clone().add(new THREE.Vector3(Math.cos(droneA) * 30, 13, Math.sin(droneA) * 30));
    tl = p.clone().add(new THREE.Vector3(0, 1, 0)); k = 1 - Math.exp(-dt * 2);
  } else {
    if (roadCam.s < 0 || carS > roadCam.s + 35) { setRoadCam(); snap = true; }
    tp = roadCam.p.clone(); tl = p.clone().add(new THREE.Vector3(0, 0.9, 0)); k = 1;
  }
  if (snap) { camPos.copy(tp); camLook.copy(tl); if (typeof taa !== 'undefined') taa.reset = true; }
  else { camPos.lerp(tp, k); camLook.lerp(tl, Math.min(1, k * 1.6)); }
  const gy = heightAt(camPos.x, camPos.z) + 0.8;
  if (camPos.y < gy) camPos.y = gy;
  camera.position.copy(camPos);
  // road vibration: fine high-frequency buzz from the chip seal plus slow body float
  if (mode === 'chase' || mode === 'hood') {
    const tt = performance.now() / 1000, a = mode === 'hood' ? 0.0045 : 0.008;
    camera.position.y += a * (Math.sin(tt * 37.1) * 0.5 + Math.sin(tt * 23.7) * 0.35 + Math.sin(tt * 5.3) * 0.6);
    camera.position.x += a * 0.5 * Math.sin(tt * 29.3 + 1.1);
  }
  camera.lookAt(camLook);
  camera.fov = mode === 'roadside' ? 38 : mode === 'hood' ? 62 : 55;
  camera.near = mode === 'hood' ? 0.06 : 0.3;
  camera.updateProjectionMatrix();
}


// Gantries over the road where the route drives into and out of the photo-built test stretch (green START, red END)
function buildTestMarkers() {
  const g = new THREE.Group(), areas = (TOWN.plan && TOWN.plan.pave) || []; if (!areas.length) return g;
  const inside = (m) => areas.some((a) => a.covers && a.covers(road.P[m * 2], road.P[m * 2 + 1]));
  const label = (txt, col) => {
    const c = document.createElement('canvas'); c.width = 512; c.height = 128; const x = c.getContext('2d');
    x.fillStyle = col; x.fillRect(0, 0, 512, 128); x.fillStyle = '#fff'; x.font = 'bold 46px sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(txt, 256, 68);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
  };
  const postM = new THREE.MeshStandardMaterial({ color: 0x9aa0a6, roughness: 0.5, metalness: 0.6 });
  let prev = inside(0), q = {};
  for (let m = 1; m < road.M; m++) {
    const now = inside(m); if (now === prev) continue; prev = now;
    const s = m * DS + (now ? 0 : -DS); roadAt(s, q);
    const start = now, half = Math.max(4, (q.hp || 4)) + 1.2, cxp = q.x + q.rx * (q.lo || 0), czp = q.z + q.rz * (q.lo || 0);
    const y0 = TOWN.roadY ? TOWN.roadY(cxp, czp) : q.y, span = half * 2, H = 5.2;
    const gan = new THREE.Group();
    for (const sd of [-1, 1]) { const p = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, H, 10), postM); p.position.set(sd * half, H / 2, 0); p.castShadow = true; gan.add(p); }
    const bar = new THREE.Mesh(new THREE.BoxGeometry(span, 0.16, 0.16), postM); bar.position.set(0, H - 0.1, 0); gan.add(bar);
    const tex = label(start ? 'TEST STRETCH START' : 'TEST STRETCH END', start ? '#1e8e3e' : '#c5221f');
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(3.6, 0.9), new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide, toneMapped: false }));
    sign.position.set(0, H - 0.65, 0); gan.add(sign);
    // a painted band across the road under it
    const band = new THREE.Mesh(new THREE.PlaneGeometry(span - 2, 0.5), new THREE.MeshBasicMaterial({ color: start ? 0x34a853 : 0xea4335, transparent: true, opacity: 0.8, depthWrite: false }));
    band.rotation.x = -Math.PI / 2; band.position.set(0, 0.04, 0); gan.add(band);
    gan.position.set(cxp, y0, czp);
    // the sign faces the oncoming driver: plane normal (+z local) must point back along the road
    gan.rotation.y = Math.atan2(-q.tx, -q.tz);
    g.add(gan);
  }
  window.__testMarkers = g.children.length; window.__testMarkerPos = g.children.map((c) => [+c.position.x.toFixed(1), +c.position.y.toFixed(1), +c.position.z.toFixed(1)]);
  return g;
}

// ---------- UI ----------
function buildUI() {
  $('routerow').innerHTML = ROUTES.map(([k, n]) => `<button data-rt="${k}" class="${k === ROUTE ? 'on' : ''}">${n}</button>`).join('');
  // the photo-built test stretch: jump the car to 20 m before the route first drives into it
  $('gotest').onclick = () => {
    const areas = (TOWN.plan && TOWN.plan.pave) || []; if (!areas.length) return;
    for (let m = 0; m < road.M; m++) {
      const x = road.P[m * 2], z = road.P[m * 2 + 1];
      if (areas.some((a) => a.covers && a.covers(x, z))) { window.__setS(Math.max(0, m * DS - 20)); return; }
    }
  };
  $('routerow').onclick = (e) => { const b = e.target.closest('button'); if (!b || b.dataset.rt === ROUTE) return; try { localStorage.setItem('hcr-route', b.dataset.rt); } catch (err) {} location.hash = ''; location.reload(); };
  if (TOWN.on) {
    const D = TOWN.data, names = [...new Set(D.route.map((p) => (p.ref ? p.ref + ' ' : '') + p.name).filter((n) => n.trim()))];
    document.querySelector('.title b').textContent = D.name;
    document.querySelector('.title span').textContent = `Real map + ${D.terrain ? 'real ground heights' : 'map data'} · ${(D.lengthM / 1609.34 || road.len / 1609.34).toFixed(1)} mi · ${names.slice(0, 3).join(' → ')}`;
  }
  $('perfbtn').onclick = () => prof.toggle(true);
  const presets = [['Dawn', () => hourForElev(4, false)], ['Morning', () => hourForElev(22, false)], ['Noon', () => hourForElev(90, false) + 0.5],
    ['Golden', () => hourForElev(6, true)], ['Dusk', () => hourForElev(-4, true)], ['Night', () => 22.5]];
  $('presets').innerHTML = presets.map(([n], i) => `<button data-p="${i}">${n}</button>`).join('');
  $('presets').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    tod.live = false; tod.hours = presets[+b.dataset.p][1](); $('tod').value = tod.hours; syncLive();
  };
  $('tod').oninput = () => { tod.live = false; tod.hours = +$('tod').value; syncLive(); };
  $('live').onclick = () => { tod.live = true; syncLive(); };
  const rowBtns = (id, items, cur, attr) => { $(id).innerHTML = items.map(([k, n]) => `<button data-${attr}="${k}" class="${k === cur ? 'on' : ''}">${n}</button>`).join(''); };
  const wxItems = [['auto', 'Auto'], ['clear', 'Clear'], ['partly', 'Partly cloudy'], ['overcast', 'Overcast'], ['rain', 'Rain'], ['fog', 'Fog']];
  rowBtns('wxrow', wxItems, weather.mode, 'w');
  $('wxrow').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; weather.set(b.dataset.w); try { localStorage.setItem('hcr-weather', b.dataset.w); } catch (err) {} rowBtns('wxrow', wxItems, weather.mode, 'w'); };
  const seItems = [['auto', 'Today'], ['spring', 'Spring'], ['summer', 'Summer'], ['fall', 'Fall'], ['winter', 'Winter']];
  rowBtns('searow', seItems, SEASON, 's');
  $('searow').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; SEASON = b.dataset.s; try { localStorage.setItem('hcr-season', SEASON); } catch (err) {} applySeason(); rowBtns('searow', seItems, SEASON, 's'); };
  const trRender = () => {
    const d = traffic ? traffic.density : 'light';
    $('trrow').innerHTML = [['off', 'No traffic'], ['light', 'Light'], ['normal', 'Busier']].map(([k, n]) => `<button data-t="${k}" class="${k === d ? 'on' : ''}">${n}</button>`).join('') + `<button data-snd="1" class="${sound.on ? 'on' : ''}">${sound.on ? 'Sound on' : 'Sound off'}</button>`;
  };
  trRender();
  $('trrow').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.snd) { if (sound.on) sound.stop(); else sound.start(); try { localStorage.setItem('hcr-sound', sound.on ? '1' : '0'); } catch (err) {} }
    else { traffic && traffic.setDensity(b.dataset.t); try { localStorage.setItem('hcr-traffic', b.dataset.t); } catch (err) {} }
    trRender();
  };
  // browsers only allow audio after a click: start the sound on the first interaction unless it was turned off
  let sndPref = '1'; try { sndPref = localStorage.getItem('hcr-sound') ?? '1'; } catch (err) {}
  if (sndPref === '1') addEventListener('pointerdown', () => { if (!sound.on) { sound.start(); trRender(); } }, { once: true });
  $('carsel').innerHTML = Object.entries(CARS).filter(([, c]) => !c.traffic).map(([k, c]) => `<button data-k="${k}" class="${k === CAR_KEY ? 'on' : ''}">${c.name}</button>`).join('');
  $('carsel').onclick = (e) => { const b = e.target.closest('button'); if (!b || b.dataset.k === CAR_KEY) return; try { localStorage.setItem('hcr-car', b.dataset.k); } catch (err) {} swapCar(b.dataset.k).catch((err) => { console.error(err); $('credit').textContent = 'Car model failed to load: ' + (err && err.message || err); }); };
  $('cams').innerHTML = cams.map((c) => `<button data-c="${c}">${c[0].toUpperCase() + c.slice(1)}</button>`).join('');
  $('cams').onclick = (e) => { const b = e.target.closest('button'); if (b) setCam(b.dataset.c); };
  $('qual').innerHTML = ['Auto', 'Low', 'High'].map((q) => `<button data-q="${q.toLowerCase()}" class="${q.toLowerCase() === QUALITY ? 'on' : ''}">${q}</button>`).join('') + `<span class="qnote">${LOW ? 'Running Low' : 'Running High'}</span>`;
  const resBtns = () => { $('resrow').innerHTML = [['auto', 'Window'], ['1080', '1080p'], ['1440', '1440p']].map(([k, n]) => `<button data-r="${k}" class="${k === RES ? 'on' : ''}">${n}</button>`).join('') + '<button data-fs="1">Fullscreen</button>'; };
  resBtns();
  $('resrow').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.fs) { const el = document.documentElement; (el.requestFullscreen ? el.requestFullscreen() : Promise.reject()).catch(() => { $('credit').textContent = 'Fullscreen is blocked in this embedded view: open the page in its own tab (or press F11).'; }); return; }
    RES = b.dataset.r; try { localStorage.setItem('hcr-res', RES); } catch (err) {} resBtns(); applySize();
  };
  addEventListener('keydown', (e) => { if (e.key === 'f' || e.key === 'F') { const el = document.documentElement; if (!document.fullscreenElement) el.requestFullscreen?.().catch(() => {}); else document.exitFullscreen(); } });
  $('aa').innerHTML = [['taa', 'TAA (smooth)'], ['sharp', 'Sharp']].map(([k, n]) => `<button data-a="${k}" class="${k === AA ? 'on' : ''}">${n}</button>`).join('');
  $('aa').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; try { localStorage.setItem('hcr-aa', b.dataset.a); } catch (err) {} location.reload(); };
  $('qual').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; try { localStorage.setItem('hcr-quality', b.dataset.q); } catch (err) {} location.reload(); };
  setCam(camMode);
  syncLive();
  addEventListener('keydown', (e) => {
    if (e.key === 'c' || e.key === 'C') setCam(cams[(cams.indexOf(camMode) + 1) % cams.length]);
    if (e.key === 'h' || e.key === 'H') setClean(!document.body.classList.contains('clean'));
    if (e.key === 'm' || e.key === 'M') setMenu(document.body.classList.contains('nomenu'));
  });
  // menu toggles (phones start with the menu tucked away so the road fills the screen)
  const small = matchMedia('(max-width: 700px), (max-height: 500px)').matches;
  let menuPref = null; try { menuPref = localStorage.getItem('hcr-menu'); } catch (e) {}
  setMenu(menuPref ? menuPref === 'open' : !small, false);
  $('menubtn').onclick = () => setMenu(document.body.classList.contains('nomenu'));
  $('cleanbtn').onclick = () => setClean(!document.body.classList.contains('clean'));
}
function setMenu(open, save = true) {
  document.body.classList.toggle('nomenu', !open);
  $('menubtn').setAttribute('aria-pressed', String(open));
  if (save) try { localStorage.setItem('hcr-menu', open ? 'open' : 'closed'); } catch (e) {}
}
function setClean(on) {
  document.body.classList.toggle('clean', on);
  $('cleanbtn').setAttribute('aria-pressed', String(on));
  $('cleanbtn').setAttribute('aria-label', on ? 'Show the speed and menu again' : 'Hide everything except the road');
}
function setCam(c) {
  camMode = c; cineT = 0; cineIdx = 0; if (c === 'roadside') setRoadCam();
  for (const b of $('cams').children) b.classList.toggle('on', b.dataset.c === c);
  updateCamera(0, true);
}
function syncLive() { $('live').classList.toggle('on', tod.live); }

// ---------- build ----------
let roadside = null, forest = null;
const GR = { grass: [], rocks: [], props: [] }, terrGroups = [];
// Low: don't even submit meshes that are past their fade-out distance (saves vertex work on integrated GPUs)
const CULL = [];
function addCull(root, dist) { root.updateMatrixWorld(true); root.traverse((o) => { if (!o.isMesh) return; const g = o.geometry; if (!o.isInstancedMesh && !g.boundingSphere) g.computeBoundingSphere(); const bs = (o.isInstancedMesh ? o.boundingSphere : g.boundingSphere).clone().applyMatrix4(o.matrixWorld); CULL.push([o, bs, o.userData.cull || dist]); }); }
const LODS = [];
let cullN = 0;
function runCull() { if (cullN++ % 6) return; for (const f of LODS) f(); const c = camera.position; for (const [o, bs, d] of CULL) o.visible = c.distanceTo(bs.center) - bs.radius < d; }
async function init() {
  const T = await loadTextures('tex/', (d, n) => status(`Loading scanned textures ${d}/${n}`));
  status('Weathering the hills'); await tick();
  if (ROUTE !== 'loop') {
    status('Loading the map route'); await tick();
    try { const r = await loadRoute(ROUTE); setTown(r.data, r.height); }
    catch (e) { console.error('route', e); ROUTE = 'loop'; }
  }
  initWorld();
  if (TOWN.on) carS = 2;
  status('Laying out the farm road'); await tick();
  buildFields();
  if (TOWN.on && TOWN.data.net) {   // map routes: plan the street network first, then grade the ground under it
    status('Laying out the streets'); await tick();
    TOWN.plan = planNetwork(TOWN.data.net, TOWN.data.trace ? TOWN.data.trace.ways : null); TOWN.plan.pave = TOWN.data.pave ? TOWN.data.pave.areas : null; { const tr = document.getElementById('testrow'); if (tr) tr.style.display = TOWN.plan.pave && TOWN.plan.pave.length ? '' : 'none'; } TOWN.net = TOWN.plan; TOWN.roadY = roadY; window.__roadY = roadY;
    carveTerrain(TOWN.plan); alignRouteLanes(TOWN.plan, road);
    // the pavement area, once: grass and the field textures must know where pavement is
    TOWN.plan.keep = keepMinor(TOWN.plan, TOWN.data);
    TOWN.plan.area = buildPavementArea(TOWN.plan, TOWN.plan.keep, TOWN.data.parking, TOWN.data.pave);
    { const inA = areaTester(TOWN.plan.area.paths); for (let k = 0; k < GRES; k++) for (let i = 0; i < GRES; i++) { const x = i * GCELL - GHALF, z = k * GCELL - GHALF; if (inA(x, z) || (GD[k * GRES + i] < 30 && medianAt(inA, x, z))) GD[k * GRES + i] = 0; } /* no trees on pavement or in medians */ raiseMedians(inA); window.__laneFix = refineLanesFromPaint(TOWN.plan, road, inA); window.__loRaw = Float32Array.from(road.LO); window.__laneChanges = settleLanes(road, DS); }
  }
  status('Shaping limestone hills'); await tick();
  const groundMat = groundMaterial(T, { low: LOW }); TOWN.groundMat = groundMat;
  const terr = buildTerrain(groundMat, LOW); scene.add(terr); terrGroups.push(terr);
  window.__G = GR; window.__terr = terr; window.__roadAt = roadAt; window.__road = road;
  status('Cutting limestone'); await tick();
  // real-terrain routes: the lidar ground is already graded; the fine corridor mesh would double up where
  // the route comes back the other way along a divided road
  const corr = TOWN.height ? new THREE.Group() : buildCorridor(groundMat); scene.add(corr); terrGroups.push(corr);
  // Low: road-corridor detail only near the camera; farther chunks swap to a 4x coarser mesh
  if (LOW && !TOWN.height) {
    const corrC = buildCorridor(groundMat, true); scene.add(corrC); terrGroups.push(corrC);
    corrC.traverse((o) => { o.layers.enable(2); o.layers.enable(FAR); });
    const pairs = corr.children.map((f, i) => [f, corrC.children[i]]).filter((p) => p[1]);
    for (const c of corrC.children.slice(pairs.length)) c.visible = false;
    LODS.push(() => { const c = camera.position; for (const [f, k] of pairs) { const far = !window.__noTerrLod && c.distanceTo(f.geometry.boundingSphere.center) - f.geometry.boundingSphere.radius > 180; f.visible = !far; k.visible = far; } terr.userData.update(c); });
  }
  const cliffs = TOWN.on ? new THREE.Group() : buildCliffs(groundMat, LOW); scene.add(cliffs);
  cliffs.traverse((o) => { o.layers.enable(DETAIL); o.layers.enable(FAR); });
  for (const g of [terr, corr]) g.traverse((o) => o.layers.enable(2));
  corr.traverse((o) => { o.renderOrder = -2; }); terr.traverse((o) => { o.renderOrder = -1; });
  for (const g of [terr, corr]) g.traverse((o) => o.layers.enable(FAR));
  { const ft = buildFarTerrain(groundMaterial(T, { bump: false, low: LOW })); ft.traverse((o) => { o.layers.enable(FAR); o.castShadow = true; o.receiveShadow = true; }); scene.add(ft); terrGroups.push(ft); }
  status('Exposing limestone outcrops'); await tick();
  const rocks = buildRocks(LOW, groundMaterial(T, { cull: LOW ? 380 : 600, rockTile: 0.32, low: LOW }), groundMaterial(T, { cull: LOW ? 60 : 90, rockTile: 0.22, low: LOW }));
  scene.add(rocks);
  GR.rocks.push(rocks, cliffs);
  if (LOW) { addCull(rocks, 400); addCull(cliffs, 450); }
  rocks.traverse((o) => o.layers.enable(DETAIL));
  window.__rocks = rocks.userData.count;
  if (!(TOWN.on && TOWN.data.net)) { const rm = buildRoadMesh(T); rm.layers.enable(2); rm.traverse((o) => { o.renderOrder = -3; }); scene.add(rm); terrGroups.push(rm); }   // map routes: the route is part of the street network
  status('Growing cedar brakes, oak mottes and prickly pear'); await tick();
  forest = await buildForest(uniforms, T, LOW ? 28 : 100, renderer, LOW ? 0.55 : 1, LOW ? 60 : 300, LOW ? 300000 : 680000);
  window.__trees = forest.count;
  for (const m of forest.cullables) addCull(m, 165);
  scene.add(forest.group);
  forest.group.traverse((o) => {
    if (!o.userData.impU || !o.isMesh) return;
    o.layers.enable(FAR);
    const U = o.userData.impU, dm = o.userData.impDepth;
    o.onBeforeShadow = (r, obj, cam, shCam) => { const v = shCam === sunFar.shadow.camera ? 1 : 0; if (U.uShadowAll.value !== v) { U.uShadowAll.value = v; dm.uniformsNeedUpdate = true; } };
  });
  status('Sowing bluebonnets'); await tick();
  const { ht, ct } = buildFieldTextures();
  const gMat = buildGrass(uniforms, ht, ct, LOW ? 5500 : 24000, { patch: LOW ? 48 : 56, h: 0.38, presence: -0.2, noBroom: true });   // short dense mat
  const gClump = buildGrass(uniforms, ht, ct, LOW ? 5500 : 42000, { patch: LOW ? 85 : 120, presence: 0.3 });                           // clumps
  scene.add(gMat, gClump);
  if (!LOW) GR.grass.push(scene.children[scene.children.push(buildGrass(uniforms, ht, ct, 30000, { patch: 300, presence: 0.28, wide: 1.7, h: 1.0, inner: 40, noBroom: true })) - 1]); // distance
  if (!LOW) for (const g of [gMat, gClump]) g.layers.set(DETAIL);
  if (!LOW) gClump.castShadow = true;
  // tall unmowed bunchgrass (little bluestem / sideoats) along fences, banks and in drifts
  const gTall = buildGrass(uniforms, ht, ct, LOW ? 3500 : 34000, { patch: LOW ? 95 : 150, h: 2.0, presence: -0.3, wide: LOW ? 1.1 : 0.8, blades: LOW ? 8 : 14, tall: true, noBroom: true });
  scene.add(gTall);
  GR.grass.push(gMat, gClump, gTall);
  if (!LOW) { gTall.layers.set(DETAIL); gTall.castShadow = true; }   // only the taller clumps throw visible shadows   // blades shadow the ground near the car
  const gates = TOWN.on ? [] : planRanches(); window.__gatesList = gates;
  if (TOWN.on) {
    status('Laying out ' + TOWN.data.name + ' from map data'); await tick();
    const town = buildTown(T, LOW); scene.add(town); terrGroups.push(town);
    townC = buildControls(T, scene, town.userData.paint); scene.add(townC.group);
    scene.add(buildTestMarkers());
    townC.group.traverse((o) => o.layers.enable(DETAIL));
    GR.props.push(townC.group);
    // speed plan along the route: speed limits, slower through corners (lateral ~2.6 m/s2), braking 2.2 m/s2
    VP = new Float32Array(road.M);
    for (let m = 0; m < road.M; m++) {
      const a = Math.max(0, m - 3), b = Math.min(road.M - 1, m + 3);
      const h1 = Math.atan2(road.T[a * 2 + 1], road.T[a * 2]), h2 = Math.atan2(road.T[b * 2 + 1], road.T[b * 2]);
      let dh = Math.abs(h2 - h1); if (dh > Math.PI) dh = 2 * Math.PI - dh;
      const kap = dh / ((b - a) * DS + 1e-3);
      VP[m] = Math.min(road.V[m], Math.sqrt(2.6 / Math.max(kap, 1e-4)));
    }
    for (let m = road.M - 2; m >= 0; m--) VP[m] = Math.min(VP[m], Math.sqrt(VP[m + 1] ** 2 + 2 * 2.2 * DS));
    for (let m = 1; m < road.M; m++) VP[m] = Math.min(VP[m], Math.sqrt(VP[m - 1] ** 2 + 2 * 1.9 * DS));   // can't accelerate faster than the car does
    SPEED = 6;
    window.__townC = townC;
  } else {
  status('Stringing fences and power lines'); await tick();
  roadside = buildRoadside(uniforms, gates);
  scene.add(roadside.group);
  roadside.group.traverse((o) => o.layers.enable(DETAIL));
  status('Hanging ranch gates'); await tick();
  ranch = buildRanch(gates, groundMat);
  scene.add(ranch.group);
  ranch.group.traverse((o) => o.layers.enable(DETAIL));
  }
  gFlowers = buildGrass(uniforms, ht, ct, LOW ? 5000 : 26000, { patch: 90, h: 0.36, presence: 0.5, blades: 5, wide: 2.6, flower: true, noBroom: true });
  scene.add(gFlowers);
  GR.grass.push(gFlowers);
  if (!TOWN.on) GR.props.push(roadside.group, ranch.group);
  rain = makeRain(LOW ? 4000 : 9000); scene.add(rain); rain.visible = false;
  if (roadside) roadside.lines = []; if (roadside) roadside.group.traverse((o) => { if (o.isLineSegments) roadside.lines.push([o.material, o.material.transparent ? 0.06 : 0.03]); });
  status('Rolling the car out'); await tick();
  try { await swapCar(CAR_KEY); } catch (e) { console.error('car model failed, keeping placeholder', e); $('credit').textContent = 'Car model failed to load: ' + (e && e.message || e); }
  placeCar(0);
  updateSky(0, true);
  updateCamera(0, true);
  forest.update(camera.position, true, camera);
  updateHeightRT(true);
  attachAtmosphere(scene);
  try { SEASON = localStorage.getItem('hcr-season') || 'auto'; weather.set(localStorage.getItem('hcr-weather') || 'auto'); } catch (e) {}
  weather.snap(); applySeason();
  status('Warming up the engine'); await tick();
  // static scenery never moves: stop three.js recomputing ~thousands of local matrices every render
  for (const g of [terrGroups, forest.group, ...GR.rocks].flat()) if (g) { g.updateMatrixWorld(true); g.traverse((o) => { o.matrixAutoUpdate = false; }); }
  renderer.compile(scene, camera);
  applySize();
  if (UPSCALE()) final.uniforms.uSharp.value = 0.5;   // upscaled image: a bit more sharpening
  buildUI();
  setupPerfTests();
  $('load').classList.add('gone');
  document.body.classList.add('ready');
  last = performance.now();
  requestAnimationFrame(loop);
  // traffic and wildlife stream in after the drive has started
  if (TOWN.on) { crossT = createCrossTraffic(scene, townC, LOW); return; }
  traffic = createTraffic(scene, LOW);
  try { traffic.setDensity(localStorage.getItem('hcr-traffic') || 'light'); } catch (e) {}
  traffic.start().then(() => { attachAtmosphere(scene); updateCredits(); });
  buildAnimals(scene, gates, LOW).then((a) => { animals = a; if (LOW) a.group.traverse((o) => { o.layers.disable(0); o.layers.enable(5); }); attachAtmosphere(a.group); updateCredits(); }).catch((e) => console.error('animals', e));
}

let last = 0, skyT = 0, fpsAcc = 0, fpsN = 0;
function loop(now) {
  if (window.__freeze) { requestAnimationFrame(loop); return; }
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  const t = now / 1000;
  const c0 = performance.now();
  prof.beginFrame(); prof.mark('misc');
  uniforms.uTime.value = t; grade.uniforms.uTime.value = t; AP.uCloudT.value = t;
  placeCar(dt);
  updateCamera(dt, townRestart); townRestart = false;
  uniforms.uCenter.value.set(camera.position.x, camera.position.z);
  { const v = new THREE.Vector3(); camera.getWorldDirection(v); const l = Math.hypot(v.x, v.z) || 1; uniforms.uFwd.value.set(v.x / l, v.z / l); }
  sky.position.copy(camera.position);
  if (!TEST.noJS) prof.t('trees LOD', () => forest.update(camera.position, false, camera));
  updateHeightRT(false);
  runCull();
  prof.t('shadow setup', () => updateShadow());
  skyT += dt; if (skyT > 0.25) { skyT = 0; prof.t('sky update', () => updateSky(t)); }
  if (!TEST.noJS) prof.t('world tick', () => tickWorld(dt, t));
  $('mph').textContent = Math.round(SPEED * 2.23694);
  $('odo').textContent = (odo / 1609.34).toFixed(1) + ' mi';
  locT += dt; if (locT > 0.5) { locT = 0; updateLocation(); }
  taa.allowDirect = !bloom.enabled;
  if (taa.enabled) { taa.jitter(...inSize()); FADE.uFrameN.value = (FADE.uFrameN.value + 0.61803) % 1; }
  if (!TEST.noRender) prof.t('render submit', () => composer.render());
  prof.endFrame();
  prof.afterFrame();
  prof.frameTime(now - (window.__lastNow || now), performance.now() - c0);
  prof.ui(now);
  fpsN++; fpsAcc += (now - (window.__lastNow || now)); window.__lastNow = now;
  if (fpsAcc > 1000) { const f = Math.round(fpsN * 1000 / fpsAcc);
    window.__fps = f;
    autoTune(f); $('fps').textContent = `${f} fps · ${LOW ? 'Low' : 'High'} · ${Math.round(inSize()[1])}p` + (UPSCALE() ? ` → ${renderer.domElement.height}p` : ''); fpsN = 0; fpsAcc = 0; }
  window.__frames = (window.__frames || 0) + 1;
  requestAnimationFrame(loop);
}

const TEST = {};
function setupPerfTests() {
  prof.items = () => [
    ['terrain + road', terrGroups],
    ['trees (+ cacti)', [forest.group]],
    ['grass + flowers', GR.grass],
    ['rocks + cliff walls', GR.rocks],
    ['fences, signs, ranches', GR.props],
    ['traffic + animals', [...(traffic ? traffic.roots() : []), animals && animals.group]],
    ['your car', [car.car]],
    ['sky', [sky]],
  ];
  prof.itemCtx = { scene, camera, realRT: ao.beautyRenderTarget, size: inSize };
  const hide = (getList) => { let saved = []; return { on: () => { saved = getList().filter(Boolean).map((o) => [o, o.visible]); for (const [o] of saved) o.visible = false; }, off: () => { for (const [o, v] of saved) o.visible = v; } }; };
  const flag = (k, extra) => ({ on: () => { TEST[k] = true; extra && extra(true); }, off: () => { TEST[k] = false; extra && extra(false); } });
  const post = [1, 2, 4].map((i) => composer.passes[i]); let postSaved = [];
  prof.experiments = [
    { name: 'half render resolution', long: true, on: () => { PR_MUL = 0.5; applySize(); }, off: () => { PR_MUL = 1; applySize(); } },
    { name: 'no shadow map updates', ...flag('noShadow', (v) => { sunNear.shadow.autoUpdate = !v && sunNear.castShadow; }) },
    { name: 'no trees', ...hide(() => [forest.group]) },
    { name: 'no grass / flowers', ...hide(() => GR.grass) },
    { name: 'no rocks / cliff walls', ...hide(() => GR.rocks) },
    { name: 'no fences / signs / ranches', ...hide(() => GR.props) },
    { name: 'no traffic / animals', ...hide(() => [...(traffic ? traffic.roots() : []), animals && animals.group]) },
    { name: 'TAA + bloom off', on: () => { postSaved = post.map((p) => p.enabled); post.forEach((p) => { p.enabled = false; }); }, off: () => post.forEach((p, i) => { p.enabled = postSaved[i]; }) },
    { name: 'skip JS updates', ...flag('noJS') },
    { name: 'skip ALL rendering (CPU only)', long: true, ...flag('noRender') },
  ];
}
let apSweepT = 0;
function tickWorld(dt, t) {
  apSweepT -= dt; if (apSweepT < 0) { apSweepT = 2; attachAtmosphere(scene); }   // safety net for anything added late
  weather.update(dt, t);
  AP.uCloudCov.value = weather.cur.cloud;
  if (rain) { const ru = rain.material.uniforms; ru.uTime.value = t; ru.uAmt.value = weather.cur.rain; ru.uWind.value.set(1.5 + ENV.uGust.value * 3, 0.8); rain.visible = weather.cur.rain > 0.01; }
  if (traffic) traffic.update(dt, carS, SPEED, (v) => { const d = new THREE.Vector3().subVectors(v.m.car.position, camera.position); const r2 = new THREE.Vector3(); camera.getWorldDirection(r2); sound.passBy(Math.sign(d.x * r2.z - d.z * r2.x) * 0.6); });
  if (ranch) ranch.update(dt, ENV.uGust.value);
  if (townC) townC.update(dt, Math.min(1, 1.8 / Math.max(expo, 0.3)) * (1 + 2 * lastNl));
  if (crossT) crossT.update(dt);
  if (animals) animals.update(dt, camera.position);
  const mode = camMode === 'cinematic' ? 'chase' : camMode;
  lens.uniforms.tDepth.value = ao.beautyRenderTarget.depthTexture; lens.uniforms.uNear.value = camera.near; lens.uniforms.uFar.value = camera.far;
  lens.uniforms.uTime.value = t; lens.uniforms.uRain.value = weather.cur.rain; lens.uniforms.uHood.value = mode === 'hood' ? 1 : 0; lens.uniforms.uAspect.value = innerWidth / innerHeight;
  { const sp = uniforms.uSunDir.value.clone().multiplyScalar(1000).add(camera.position).project(camera);
    const inFront = sp.z < 1 && Math.abs(sp.x) < 1.3 && Math.abs(sp.y) < 1.3 && uniforms.uSunDir.value.y > -0.02;
    lens.uniforms.uSun.value.set(sp.x * 0.5 + 0.5, sp.y * 0.5 + 0.5); lens.uniforms.uSunOn.value = inFront ? (1 - weather.cur.ovc) : 0; }
  taa.blurAmount = (window.__noBlur || LOW) ? 0 : Math.min(0.8, 0.5 * (1 / 60) / Math.max(dt, 1 / 240));
  sound.update(dt, { speed: SPEED, cabin: mode === 'hood', gust: ENV.uGust.value, rain: weather.cur.rain, wet: ENV.uWet.value, elev: lastElev, morning: new Date(currentDate()).getHours() < 12, season: curSeason() });
}
// Low: if the laptop still can't hold ~28 fps, step the render scale down (at most twice, early on)
let tuneN = 0, tuneSamples = [];
function autoTune(f) {
  if (!LOW || RES !== 'auto' || tuneN >= 2 || performance.now() < 15000) return;
  tuneSamples.push(f); if (tuneSamples.length < 3) return;
  const avg = tuneSamples.reduce((a, b) => a + b) / tuneSamples.length; tuneSamples = [];
  if (avg < 22) { LOW_SCALE = 0.67; BUDGET = 470; tuneN = 2; applySize(); }   // one gentle step only: resolution costs little on these GPUs, blur costs a lot
  else tuneN = 2;
}
function curSeason() { return SEASON === 'auto' ? seasonForDate(currentDate()) : SEASON; }
let appliedSeason = null;
function applySeason() {
  const k = curSeason(); if (k === appliedSeason) return; appliedSeason = k;
  const S = SEASONS[k];
  ENV.uGrassTint.value.setRGB(...S.tint); ENV.uGreen.value = S.green;
  if (forest && forest.setSeason) forest.setSeason(S);
  if (gFlowers) gFlowers.visible = S.flowers > 0.5;
}
// Low + TAA: temporal upscaling. The 3D scene renders ~BUDGET lines; TAA rebuilds a full-resolution image
// from the jittered frames (FSR 2 style), and the final pass runs at screen resolution.
const UPSCALE = () => LOW && AA === 'taa';
let BUDGET = 560;
const outPR = () => RES === 'auto' ? Math.min(window.devicePixelRatio, 1.5) : Math.min(3, Math.max(0.5, (+RES) / innerHeight));
const inScale = () => PR_MUL * (UPSCALE() ? Math.min(1, BUDGET / (innerHeight * outPR())) : 1);
function applySize() {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  const opr = UPSCALE() ? outPR() : pixelRatioFor(), ipr = UPSCALE() ? opr * inScale() : opr;
  renderer.setPixelRatio(opr); renderer.setSize(innerWidth, innerHeight);
  composer.setPixelRatio(ipr); composer.setSize(innerWidth, innerHeight);   // (composer sizes every pass, AO included, at the render resolution)
  taa.setOutput(UPSCALE() ? renderer.domElement.width : 0, UPSCALE() ? renderer.domElement.height : 0);
  grade.uniforms.uRes.value.set(renderer.domElement.width, renderer.domElement.height);
  taa.reset = true;
}
const inSize = () => [composer.renderTarget1.width, composer.renderTarget1.height];
addEventListener('resize', applySize);

// test hooks
window.__setHours = (h) => { tod.live = false; tod.hours = h; updateSky(performance.now() / 1000, true); };
window.__setCam = (c) => setCam(c);
window.__setS = (v) => { carS = v; odo = 0; placeCar(0); updateCamera(0, true); forest.update(camera.position, true, camera); updateShadow(); updateHeightRT(true); };
window.__roadLen = () => road.len;
window.__renderOnce = () => { const t = performance.now() / 1000; uniforms.uCenter.value.set(camera.position.x, camera.position.z); sky.position.copy(camera.position); forest.update(camera.position); updateHeightRT(false); taa.jitter(...inSize()); FADE.uFrameN.value = (FADE.uFrameN.value + 0.61803) % 1; composer.render(); };
window.__hourForElev = hourForElev;
window.__bloom = (v) => { bloom.enabled = v; };
window.__ao = (v) => { ao.enabled = v; };
window.__look = (x, y, z, tx, ty, tz) => { camera.position.set(x, y, z); camera.lookAt(tx, ty, tz); camera.updateMatrixWorld(); taa.reset = true; };
window.__swapCar = (k) => swapCar(k);
window.__carPos = () => car.car.position.toArray();
window.__AP = AP; window.__THREE = THREE;
window.__weather = (m) => { weather.set(m); weather.snap(); updateSky(performance.now() / 1000, true); };
window.__season = (k) => { SEASON = k; applySeason(); };
window.__tick = (dt) => tickWorld(dt, performance.now() / 1000);
window.__traffic = () => traffic;
window.__spawnTraffic = () => traffic.debugSpawn(carS);
window.__gates = () => ranch && ranch.group.children.length;
window.__animals = () => animals;
window.__dbg = { THREE, scene, renderer, camera, composer, sun, taa, FADE, get forest() { return forest; } };

init().catch((e) => { status('Something broke: ' + e.message); console.error(e); });
window.__budget = (b) => { BUDGET = b; applySize(); };
window.__step = (dt, n) => { const log = []; for (let i = 0; i < n; i++) { if (townC) townC.update(dt, 1); if (crossT) crossT.update(dt); placeCar(dt); if (i % Math.round(1 / dt) === 0) log.push([+carS.toFixed(1), +SPEED.toFixed(1), townC ? townC.controls.map((c) => c.type === 'stop' ? (c.cleared ? 'clr' : 'stop') : c.app.state).join('') : '']); } return log; };
window.__crossT = () => crossT;
