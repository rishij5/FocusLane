import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

// Physically based clear-sky model (Rayleigh + Mie aerosols + ozone, single scattering with an
// approximate multiple-scattering term). The same model runs on the GPU (sky-view LUT, sky dome,
// aerial perspective) and on the CPU (sun colour, sky irradiance), so sky, light and haze always agree.
export const ATMO = {
  Rg: 6360e3, Rt: 6460e3,
  bR: [5.802e-6, 13.558e-6, 33.1e-6], HR: 8000,
  bMs: 3.996e-6, bMe: 4.44e-6, HM: 1200, g: 0.76,
  bO: [0.65e-6, 1.881e-6, 0.085e-6],
  mie: 1.8,          // Texas haze: ~2.4x the standard clear-day aerosol load
  h0: 420,           // viewer altitude above sea level (Hill Country)
  ms: 0.55,          // multiple-scattering strength
};

export const GLSL_ATMO = /* glsl */`
const float Rg = ${ATMO.Rg.toFixed(1)}, Rt = ${ATMO.Rt.toFixed(1)};
const vec3 bR = vec3(${ATMO.bR.map((v) => v.toExponential(4)).join(',')});
const vec3 bO = vec3(${ATMO.bO.map((v) => v.toExponential(4)).join(',')});
const float bMs = ${ATMO.bMs.toExponential(4)}, bMe = ${ATMO.bMe.toExponential(4)};
uniform float uMie;
vec3 dens(float h){ return vec3(exp(-h/${ATMO.HR.toFixed(1)}), exp(-h/${ATMO.HM.toFixed(1)}), max(0.0, 1.0 - abs(h - 25000.0)/15000.0)); }
vec3 ext(vec3 d){ return bR*d.x + vec3(bMe*uMie)*d.y + bO*d.z; }
// distance along ray (origin o relative to planet centre, unit dir) to sphere of radius R; -1 if none
float sph(vec3 o, vec3 d, float R){ float b = dot(o,d), c = dot(o,o) - R*R, D = b*b - c; if (D < 0.0) return -1.0; float s = sqrt(D); float t0 = -b - s, t1 = -b + s; return t0 > 0.0 ? t0 : (t1 > 0.0 ? t1 : -1.0); }
vec3 sunT(vec3 p, vec3 s){
  float tg = sph(p, s, Rg); if (tg > 0.0) return vec3(0.0);
  float tt = sph(p, s, Rt); vec3 od = vec3(0.0); const int N = 10; float dt = tt / float(N);
  for (int i = 0; i < N; i++){ vec3 q = p + s * (float(i)+0.5)*dt; od += ext(dens(length(q) - Rg)) * dt; }
  return exp(-od);
}
vec3 skyRad(vec3 d, vec3 s, float h0){
  vec3 o = vec3(0.0, Rg + h0, 0.0);
  float tt = sph(o, d, Rt), tg = sph(o, d, Rg);
  float tmax = tg > 0.0 ? tg : tt;
  float mu = dot(d, s);
  float pR = 3.0/(16.0*PI) * (1.0 + mu*mu);
  const float g = ${ATMO.g.toFixed(3)};
  float pM = 3.0/(8.0*PI) * (1.0-g*g)*(1.0+mu*mu) / ((2.0+g*g)*pow(1.0+g*g-2.0*g*mu, 1.5));
  vec3 L = vec3(0.0), od = vec3(0.0);
  const int N = 28; float tp = 0.0;
  for (int i = 0; i < N; i++){
    float u = (float(i)+1.0)/float(N); float t = tmax * u*u; float dt = t - tp; tp = t;
    vec3 q = o + d * (t - dt*0.5); float h = length(q) - Rg;
    vec3 dn = dens(h); vec3 e = ext(dn);
    vec3 Tv = exp(-(od + e*dt*0.5));
    vec3 Ts = sunT(q, s);
    vec3 sR = bR*dn.x, sM = vec3(bMs*uMie*dn.y);
    L += Tv * (Ts * (sR*pR + sM*pM) + (sR + sM) * ${ATMO.ms.toFixed(3)} * (0.08 * Ts + 0.012 * dot(Ts, vec3(0.3333)))) * dt;
    od += e*dt;
  }
  return L;
}
`;

// ---------------- CPU mirror ----------------
const { Rg, Rt, bR, bO, bMs, bMe, HR, HM } = ATMO;
function sph(o, d, R) { const b = o[0] * d[0] + o[1] * d[1] + o[2] * d[2], c = o[0] * o[0] + o[1] * o[1] + o[2] * o[2] - R * R, D = b * b - c; if (D < 0) return -1; const s = Math.sqrt(D), t0 = -b - s, t1 = -b + s; return t0 > 0 ? t0 : t1 > 0 ? t1 : -1; }
function extAt(h, out) {
  const r = Math.exp(-h / HR), m = Math.exp(-h / HM) * ATMO.mie, oz = Math.max(0, 1 - Math.abs(h - 25000) / 15000);
  for (let k = 0; k < 3; k++) out[k] = bR[k] * r + bMe * m + bO[k] * oz;
  return out;
}
const _e = [0, 0, 0];
export function sunTransmittance(p, s, N = 24) {
  if (sph(p, s, Rg) > 0) return [0, 0, 0];
  const tt = sph(p, s, Rt), dt = tt / N, od = [0, 0, 0];
  for (let i = 0; i < N; i++) {
    const t = (i + 0.5) * dt, q = [p[0] + s[0] * t, p[1] + s[1] * t, p[2] + s[2] * t];
    extAt(Math.hypot(q[0], q[1], q[2]) - Rg, _e);
    for (let k = 0; k < 3; k++) od[k] += _e[k] * dt;
  }
  return od.map((v) => Math.exp(-v));
}
function skyRad(d, s, h0) {
  const o = [0, Rg + h0, 0];
  const tt = sph(o, d, Rt), tg = sph(o, d, Rg), tmax = tg > 0 ? tg : tt;
  const mu = d[0] * s[0] + d[1] * s[1] + d[2] * s[2], g = ATMO.g;
  const pR = 3 / (16 * Math.PI) * (1 + mu * mu);
  const pM = 3 / (8 * Math.PI) * (1 - g * g) * (1 + mu * mu) / ((2 + g * g) * Math.pow(1 + g * g - 2 * g * mu, 1.5));
  const L = [0, 0, 0], od = [0, 0, 0], N = 16;
  let tp = 0;
  for (let i = 0; i < N; i++) {
    const u = (i + 1) / N, t = tmax * u * u, dt = t - tp; tp = t;
    const tm = t - dt * 0.5, q = [o[0] + d[0] * tm, o[1] + d[1] * tm, o[2] + d[2] * tm], h = Math.hypot(q[0], q[1], q[2]) - Rg;
    const r = Math.exp(-h / HR), m = Math.exp(-h / HM) * ATMO.mie;
    extAt(h, _e);
    const Ts = sunTransmittance(q, s, 8), Tavg = (Ts[0] + Ts[1] + Ts[2]) / 3;
    for (let k = 0; k < 3; k++) {
      const Tv = Math.exp(-(od[k] + _e[k] * dt * 0.5)), sR = bR[k] * r, sM = bMs * m;
      L[k] += Tv * (Ts[k] * (sR * pR + sM * pM) + (sR + sM) * ATMO.ms * (0.08 * Ts[k] + 0.012 * Tavg)) * dt;
      od[k] += _e[k] * dt;
    }
  }
  return L;
}
// sun colour at the viewer, sun at cloud height, and sky irradiance on a horizontal surface (per unit sun)
export function skyLighting(sunDir) {
  const s = [sunDir.x, sunDir.y, sunDir.z];
  const sunGround = sunTransmittance([0, Rg + ATMO.h0, 0], s);
  const sunCloud = sunTransmittance([0, Rg + ATMO.h0 + 2200, 0], s);
  // irradiance: integrate the upper hemisphere with a small fixed set of directions
  const irr = [0, 0, 0], hor = [0, 0, 0], zen = skyRad([0, 1, 0], s, ATMO.h0);
  let wsum = 0;
  const az0 = Math.atan2(s[2], s[0]);
  for (const el of [0.06, 0.35, 0.75, 1.2]) for (let a = 0; a < 8; a++) {
    const az = az0 + a * Math.PI / 4, c = Math.cos(el);
    const d = [Math.cos(az) * c, Math.sin(el), Math.sin(az) * c];
    const L = skyRad(d, s, ATMO.h0);
    const w = Math.sin(el) * Math.cos(el);      // cosine-weighted, per unit solid angle (dA ~ cos(el))
    for (let k = 0; k < 3; k++) irr[k] += L[k] * w;
    wsum += w;
    if (el === 0.06) for (let k = 0; k < 3; k++) hor[k] += L[k] / 8;
  }
  for (let k = 0; k < 3; k++) irr[k] = irr[k] / wsum * Math.PI;   // E = pi * <L cos> / <cos>
  return { sunGround, sunCloud, irr, hor, zen };
}

// ---------------- sky-view LUT (GPU) ----------------
export class SkyLUT {
  constructor(renderer, W = 192, H = 128) {
    this.renderer = renderer;
    this.rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping });
    this.uniforms = { uSun: { value: new THREE.Vector3(0, 1, 0) }, uMie: { value: ATMO.mie }, uGain: { value: 1 }, uNight: { value: new THREE.Color() } };
    this.quad = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: this.uniforms, depthTest: false, depthWrite: false,
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: /* glsl */`
        #define PI 3.141592653589793
        varying vec2 vUv; uniform vec3 uSun; uniform float uGain; uniform vec3 uNight;
        ${GLSL_ATMO}
        void main(){
          float phi = vUv.x * PI;
          float v = vUv.y - 0.5; float el = sign(v) * (4.0*v*v) * PI * 0.5;
          vec2 sxz = length(uSun.xz) > 1e-4 ? normalize(uSun.xz) : vec2(1.0, 0.0);
          float ca = cos(phi), sa = sin(phi);
          vec2 dxz = vec2(sxz.x*ca - sxz.y*sa, sxz.x*sa + sxz.y*ca) * cos(el);
          vec3 d = normalize(vec3(dxz.x, sin(el), dxz.y));
          vec3 L = skyRad(d, uSun, ${ATMO.h0.toFixed(1)}) * uGain + uNight;
          gl_FragColor = vec4(L, 1.0);
        }`,
    }));
  }
  update(sunDir, gain, nightCol) {
    this.uniforms.uSun.value.copy(sunDir); this.uniforms.uGain.value = gain; this.uniforms.uNight.value.copy(nightCol);
    const r = this.renderer, prev = r.getRenderTarget();
    r.setRenderTarget(this.rt); this.quad.render(r); r.setRenderTarget(prev);
  }
}
// GLSL to sample the LUT for a world direction
export const GLSL_LUT = /* glsl */`
vec3 skyLUT(sampler2D lut, vec3 d, vec3 s){
  vec2 sxz = length(s.xz) > 1e-4 ? normalize(s.xz) : vec2(1.0, 0.0);
  vec2 dxz = length(d.xz) > 1e-4 ? normalize(d.xz) : sxz;
  float phi = acos(clamp(dot(dxz, sxz), -1.0, 1.0));
  float el = asin(clamp(d.y, -1.0, 1.0));
  float v = 0.5 + 0.5 * sign(el) * sqrt(abs(el) / (0.5*3.141592653589793));
  return texture2D(lut, vec2(phi / 3.141592653589793, v)).rgb;
}`;
