import * as THREE from 'three';

// Weather + season state. Everything is driven through a few shared uniforms that the ground, road,
// grass, tree and sky shaders read, so a change is instant and costs nothing per frame.
export const ENV = {
  uWet: { value: 0 },          // 0 dry .. 1 soaked
  uOvercast: { value: 0 },     // greys the sky and flattens the light
  uGust: { value: 0.4 },       // wind strength for trees/grass
  uGrassTint: { value: new THREE.Color(1, 1, 1) },
  uGreen: { value: 0 },        // 0 dormant straw .. 1 spring green
};

export const WEATHERS = {
  clear:    { cloud: 0.12, ovc: 0.0, rain: 0, fog: 0, wind: 0.35 },
  partly:   { cloud: 0.42, ovc: 0.0, rain: 0, fog: 0, wind: 0.45 },
  overcast: { cloud: 0.97, ovc: 0.8, rain: 0, fog: 0.15, wind: 0.5 },
  rain:     { cloud: 1.0, ovc: 0.95, rain: 1, fog: 0.35, wind: 0.8 },
  fog:      { cloud: 0.6, ovc: 0.55, rain: 0, fog: 1, wind: 0.1 },
};
const AUTO_SEQ = ['clear', 'partly', 'partly', 'clear', 'overcast', 'rain', 'overcast', 'partly', 'fog', 'clear'];

export const SEASONS = {
  //          grass tint                  green  shin-oak leaves     live-oak  wildflowers
  spring: { tint: [0.92, 1.02, 0.86], green: 0.75, shin: 0xc9d79a, oak: 0xd6e2a8, flowers: 1 },
  summer: { tint: [0.98, 1.0, 0.9],  green: 0.35, shin: 0xbfd09a, oak: 0xc6d29e, flowers: 0.15 },
  fall:   { tint: [1.04, 0.97, 0.88], green: 0.1,  shin: 0xd98a3e, oak: 0xc4cc98, flowers: 0 },
  winter: { tint: [1.0, 0.97, 0.92], green: 0.0,  shin: 0x9a7d5a, oak: 0xbfc797, flowers: 0 },
};
export function seasonForDate(d = new Date()) {
  const m = d.getMonth();
  return m >= 2 && m <= 4 ? 'spring' : m >= 5 && m <= 7 ? 'summer' : m >= 8 && m <= 10 ? 'fall' : 'winter';
}

export class Weather {
  constructor() {
    this.mode = 'auto'; this.cur = { ...WEATHERS.clear }; this.target = WEATHERS.clear; this.autoIdx = 0; this.autoT = 60 + Math.random() * 120;
    this.gustT = 0; this.gust = 0.4;
  }
  set(mode) { this.mode = mode; if (mode !== 'auto') this.target = WEATHERS[mode]; }
  snap() { Object.assign(this.cur, this.target); }
  update(dt, t) {
    if (this.mode === 'auto') {
      this.autoT -= dt;
      if (this.autoT < 0) { this.autoIdx = (this.autoIdx + 1) % AUTO_SEQ.length; this.target = WEATHERS[AUTO_SEQ[this.autoIdx]]; this.autoT = 150 + Math.random() * 240; }
    }
    // weather eases over ~40 s; wetness lags the rain (dries slowly)
    const k = Math.min(1, dt / 40);
    for (const key of ['cloud', 'ovc', 'rain', 'fog', 'wind']) this.cur[key] += (this.target[key] - this.cur[key]) * k;
    const wetTarget = this.cur.rain > 0.3 ? 1 : 0;
    ENV.uWet.value += (wetTarget - ENV.uWet.value) * Math.min(1, dt / (wetTarget ? 25 : 120));
    ENV.uOvercast.value = this.cur.ovc;
    // gusts: slow swell plus occasional sharp puffs
    this.gustT -= dt; if (this.gustT < 0) { this.gustT = 3 + Math.random() * 9; this.puff = 0.4 + Math.random() * 0.6; }
    this.puff = (this.puff || 0) * Math.exp(-dt * 0.6);
    const base = this.cur.wind * (0.75 + 0.25 * Math.sin(t * 0.09) * Math.sin(t * 0.031 + 1.3));
    ENV.uGust.value = Math.min(1.6, base + this.puff * this.cur.wind);
  }
}

// rain streaks in a box that travels with the camera
export function makeRain(count = 9000) {
  const pos = new Float32Array(count * 6), seed = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    const x = Math.random(), y = Math.random(), z = Math.random();
    for (const k of [0, 1]) { pos[i * 6 + k * 3] = x; pos[i * 6 + k * 3 + 1] = y; pos[i * 6 + k * 3 + 2] = z; seed[i * 2 + k] = k; }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aEnd', new THREE.BufferAttribute(seed, 1));
  const mat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, fog: false,
    uniforms: { uTime: { value: 0 }, uAmt: { value: 0 }, uWind: { value: new THREE.Vector2(2, 1) }, uLight: { value: new THREE.Color(0.5, 0.5, 0.5) } },
    vertexShader: `attribute float aEnd; uniform float uTime, uAmt; uniform vec2 uWind; varying float vA;
      void main(){
        const vec3 B = vec3(46.0, 22.0, 46.0);
        vec3 vel = vec3(uWind.x, -9.0, uWind.y);
        vec3 p = position * B + vel * uTime;
        p = mod(p - (cameraPosition - B * 0.5), B) + (cameraPosition - B * 0.5);
        p -= vel * 0.045 * aEnd;
        vA = uAmt * (1.0 - aEnd * 0.7) * step(position.x, uAmt * 0.999 + 0.001);
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: `uniform vec3 uLight; varying float vA; void main(){ if (vA < 0.01) discard; gl_FragColor = vec4(uLight, vA * 0.6); }`,
  });
  const lines = new THREE.LineSegments(g, mat);
  lines.frustumCulled = false; lines.renderOrder = 5;
  return lines;
}
