import * as THREE from 'three';
import { GLSL_NOISE, clamp, smooth } from './noise.js';
import { GLSL_LUT } from './skymodel.js';

// Real solar position (good to ~0.5°) for a lat/lon and Date
export function sunDirection(date, lat, lon) {
  const rad = Math.PI / 180;
  const d = (date.getTime() - Date.UTC(2000, 0, 1, 12)) / 86400000;
  const g = (357.529 + 0.98560028 * d) * rad;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * rad;
  const e = (23.439 - 0.00000036 * d) * rad;
  const RA = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const GMST = ((18.697374558 + 24.06570982441908 * d) % 24 + 24) % 24;
  const H = (GMST * 15 + lon) * rad - RA;
  const la = lat * rad;
  const alt = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(H));
  const A = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(la) - Math.tan(dec) * Math.cos(la)); // from south, + west
  // world: +x east, -z north, +z south
  return new THREE.Vector3(-Math.sin(A) * Math.cos(alt), Math.sin(alt), Math.cos(A) * Math.cos(alt));
}

// Sky dome: physically based sky radiance from the sky-view LUT, plus sun disk, clouds, stars and moon.
export function makeSky(uniforms, lut, opts = {}) {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      uSunDir: uniforms.uSunDir, uTime: uniforms.uTime, uLUT: { value: lut.rt.texture },
      uSunC: { value: new THREE.Color() }, uCloudSun: { value: new THREE.Color() }, uCloudAmb: { value: new THREE.Color() },
      uGround: { value: new THREE.Color() }, uNight: { value: 0 }, uOvercast: { value: 0 }, uCloud: { value: 0.42 }, uDisk: { value: opts.env ? 0 : 1 },
    },
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main(){ vDir = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position,1.0); gl_Position = p.xyww; }`,
    fragmentShader: /* glsl */`
      uniform vec3 uSunDir, uSunC, uCloudSun, uCloudAmb, uGround; uniform float uNight, uTime, uCloud, uDisk, uOvercast;
      uniform sampler2D uLUT;
      varying vec3 vDir;
      ${GLSL_NOISE}
      ${GLSL_LUT}
      float h31(vec3 p){ p = fract(p*0.3183099+0.1); p*=17.0; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
      void main(){
        vec3 d = normalize(vDir);
        float y = d.y;
        vec3 col;
        vec3 hz = skyLUT(uLUT, normalize(vec3(d.x, 0.004, d.z)), uSunDir);
        if (y > 0.0) col = skyLUT(uLUT, d, uSunDir);
        else col = mix(hz, uGround, smoothstep(0.0, -0.12, y));   // below the horizon: haze over the ground
        float sd = max(dot(d, uSunDir), 0.0);
        // overcast: a flat, bright-grey sky (brightest toward the sun's glow, darker at the zenith)
        { float L = dot(col, vec3(0.2126,0.7152,0.0722));
          vec3 grey = vec3(L) * vec3(0.96, 0.98, 1.02) * (1.0 + 0.6*pow(sd, 3.0)) * (0.85 + 0.25*smoothstep(0.4, 0.0, y));
          col = mix(col, grey, uOvercast * 0.9); }
        // stars + faint galaxy band
        if (uNight > 0.01 && y > 0.0) {
          vec3 p = d * 260.0; vec3 cell = floor(p); float r = h31(cell);
          if (r > 0.985) {
            float dist = length(fract(p) - 0.5 - (vec3(h31(cell+1.3),h31(cell+2.7),h31(cell+5.1))-0.5)*0.6);
            float tw = 0.65 + 0.35*sin(uTime*2.0 + r*60.0);
            col += vec3(0.9,0.95,1.0) * smoothstep(0.09, 0.0, dist) * uNight * tw * (r-0.985)*120.0 * smoothstep(0.0,0.25,y) * 0.06;
          }
          float band = exp(-pow(dot(d, normalize(vec3(0.3,0.5,0.8))), 2.0)*18.0);
          col += vec3(0.002,0.0025,0.004) * band * uNight * vfbm(d.xz*6.0) * smoothstep(0.0,0.3,y);
        }
        // sun disk with limb darkening (drawn before clouds so clouds cover it)
        float disk = smoothstep(0.99996, 0.99998, sd);
        float limb = sqrt(max(0.0, 1.0 - (1.0 - sd) / (1.0 - 0.99996)));
        col += uSunC * disk * (0.45 + 0.55*limb) * 60.0 * uDisk * (1.0 - uOvercast);
        // broken cumulus / stratocumulus deck at ~2 km
        if (y > 0.0) {
          vec2 uv = d.xz / (y + 0.06) * 0.55 + vec2(uTime*0.0016, uTime*0.0006);
          vec2 w = vec2(vfbm(uv*0.7 + 7.0), vfbm(uv*0.7 - 3.0)) - 0.5;
          vec2 q = uv + w * 0.9;
          float n = vfbm(q*0.9) * 0.7 + vfbm(q*2.7 + 3.0) * 0.3 + vfbm(q*8.0)*0.08;
          float cov = uCloud;
          float c = smoothstep(1.0 - cov, 1.0 - cov + 0.22, n);
          float thick = smoothstep(1.0 - cov, 1.25 - cov*0.5, n);
          // light: sun side brighter, thick cores darker, forward-scatter silver lining near the sun
          float toward = vfbm(q*0.9 + normalize(uSunDir.xz + 1e-4)*0.06) - vfbm(q*0.9);
          float lit = clamp(0.62 - toward*5.0 - thick*0.35, 0.05, 1.0);
          float fwd = pow(sd, 8.0) * (1.0 - thick) * 2.5;
          vec3 cloudCol = uCloudAmb * (0.75 - thick*0.25) + uCloudSun * (lit*0.42 + fwd) ;
          cloudCol = mix(cloudCol, vec3(dot(cloudCol, vec3(0.3,0.59,0.11))) * 0.62, uOvercast * 0.85);
          cloudCol = mix(cloudCol, vec3(0.004,0.005,0.009), uNight*0.9);
          // distant clouds sink into the horizon haze
          float hzf = exp(-y * 9.0);
          cloudCol = mix(cloudCol, col, clamp(hzf*0.85, 0.0, 0.95));
          col = mix(col, cloudCol, c * smoothstep(0.0, 0.05, y));
        }
        // moon
        vec3 md = normalize(vec3(-uSunDir.x, 0.55, -uSunDir.z));
        float mdisk = smoothstep(0.99996, 0.99998, max(dot(d, md),0.0));
        col += vec3(0.5,0.5,0.47) * mdisk * uNight * uDisk + vec3(0.004,0.005,0.008)*pow(max(dot(d,md),0.0),40.0)*uNight;
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(30000, 64, 32), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  return mesh;
}
