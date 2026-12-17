import * as THREE from 'three';
import { GLSL_LUT } from './skymodel.js';

// Aerial perspective: replaces three.js fog with height-aware, wavelength-dependent extinction plus
// Rayleigh + Mie in-scattering toward the sun (warm haze into the sun at golden hour, blue far hills at noon).
export const AP = {
  uCheap: { value: 0 },
  uApSun: { value: new THREE.Vector3(0, 1, 0) },
  uApSunCol: { value: new THREE.Color(1, 1, 1) },
  uApSunDir: { value: new THREE.Vector3(0, 1, 0) },   // true sun direction (for the sky LUT)
  uSkyLUT: { value: null },
  uCloudCov: { value: 0.42 },        // shared with the sky dome's cloud coverage
  uCloudT: { value: 0 },
  uOvercast: { value: 0 },
};

THREE.ShaderChunk.fog_pars_vertex = `
#ifdef USE_FOG
  varying float vFogDepth; varying vec3 vFogView;
#endif`;
THREE.ShaderChunk.fog_vertex = `
#ifdef USE_FOG
  vFogDepth = - mvPosition.z; vFogView = mvPosition.xyz;
#endif`;
THREE.ShaderChunk.fog_pars_fragment = `
#ifdef USE_FOG
  uniform vec3 fogColor; varying float vFogDepth; varying vec3 vFogView;
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear; uniform float fogFar;
  #endif
  uniform vec3 uApSun; uniform vec3 uApSunCol; uniform vec3 uApSunDir; uniform sampler2D uSkyLUT;
  uniform float uCloudCov; uniform float uCloudT; uniform float uOvercast; uniform float uCheap;
  float cHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float cNoise(vec2 p){ vec2 i = floor(p), f = fract(p); vec2 u = f*f*(3.0-2.0*f);
    return mix(mix(cHash(i), cHash(i+vec2(1,0)), u.x), mix(cHash(i+vec2(0,1)), cHash(i+vec2(1,1)), u.x), u.y); }
  float cFbm(vec2 p){ float s = 0.0, a = 0.5; for (int i = 0; i < 4; i++){ s += a*cNoise(p); p = p*2.03 + vec2(17.1, 9.2); a *= 0.5; } return s; }
  // shadow of the cloud deck (~1.6 km up) on a world point, looked up along the sun ray
  float cloudShadow(vec3 wp){
    vec3 sd = normalize(uApSunDir);
    if (sd.y < 0.02 || uCloudCov < 0.02) return 1.0;   // clear sky: no cloud shadows to compute
    vec2 cp = wp.xz + sd.xz / sd.y * (1600.0 - wp.y);
    vec2 q = cp / 520.0 + vec2(uCloudT * 0.006, uCloudT * 0.0023);
    float n;
    if (uCheap > 0.5) n = cFbm(q*0.9 + vec2(cNoise(q*0.6 + 7.0), cNoise(q*0.6 - 3.0)) * 0.5);   // Low: one fbm, cheap warp
    else {
      vec2 w = vec2(cFbm(q*0.7 + 7.0), cFbm(q*0.7 - 3.0)) - 0.5;
      q += w * 0.9;
      n = cFbm(q*0.9) * 0.7 + cFbm(q*2.7 + 3.0) * 0.3;
    }
    float c = smoothstep(1.0 - uCloudCov, 1.0 - uCloudCov + 0.26, n);
    return 1.0 - (0.72 + 0.24 * uOvercast) * c;
  }
  ${GLSL_LUT}
#endif`;
THREE.ShaderChunk.fog_fragment = `
#ifdef USE_FOG
  {
    vec3 apDir = normalize((vec4(vFogView, 0.0) * viewMatrix).xyz);
    float apD = length(vFogView);
    #ifdef FOG_EXP2
      float apK = fogDensity;
    #else
      float apK = 0.0002;
    #endif
    const float Hs = 150.0;
    float h0 = cameraPosition.y, dy = apDir.y * apD;
    float hf = abs(dy) > 0.5 ? Hs * (exp(-h0 / Hs) - exp(-(h0 + dy) / Hs)) / dy : exp(-(h0 + dy * 0.5) / Hs);
    hf = clamp(hf, 0.4, 1.6);
    float od = apK * apD * hf;
    vec3 ext = exp(-od * vec3(0.55, 0.80, 1.25));
    // in-scattered light = the sky's own radiance just above the horizon in this direction
    vec3 ins = skyLUT(uSkyLUT, normalize(vec3(apDir.x, max(apDir.y, 0.004), apDir.z)), uApSunDir);
    gl_FragColor.rgb = gl_FragColor.rgb * ext + ins * (1.0 - ext);
  }
#endif`;

// Leaf / blade translucency toward the sun (uses the fog varyings, so it costs almost nothing)
export const TRANSLUCENT = `
#ifdef USE_FOG
  {
    vec3 tvw = normalize((vec4(vFogView, 0.0) * viewMatrix).xyz);
    float tr = pow(clamp(dot(tvw, uApSun), 0.0, 1.0), 4.0);
    outgoingLight += diffuseColor.rgb * uApSunCol * tr * 1.4;
  }
#endif
#include <opaque_fragment>`;

// Give every material in the scene the shared atmosphere uniforms (keeps each material's own shader patch + cache key)
export function attachAtmosphere(root) {
  const seen = new Set();
  root.traverse((o) => {
    const mats = [].concat(o.material || [], o.customDepthMaterial || []);
    for (const m of mats) {
      if (!m || seen.has(m) || m.isShaderMaterial || m.userData.apDone) continue;
      seen.add(m); m.userData.apDone = true;
      const prev = m.onBeforeCompile, key = m.customProgramCacheKey();
      m.onBeforeCompile = function (sh, r) { if (prev) prev.call(this, sh, r); Object.assign(sh.uniforms, AP); };
      m.customProgramCacheKey = () => key + '|ap';
      m.needsUpdate = true;
    }
  });
}

// Three-cascade sun shadows (light 2 = far cascade). Light 0 = wide cascade (everything), light 1 = a black "detail" light whose
// tight, high-resolution shadow map only holds the car and small props near it. Light 0 is shadowed by
// both maps, so the car and nearby props get crisp shadows without re-rendering the forest.
{
  const src = THREE.ShaderChunk.lights_fragment_begin;
  const a = `DirectionalLight directionalLight;`;
  const b = `directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;`;
  if (!src.includes(a) || !src.includes(b)) console.warn('shadow cascade patch: chunk changed');
  THREE.ShaderChunk.lights_fragment_begin = src.replace(a, `float detailShadow = 1.0;
	#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 1
	if ( receiveShadow ) detailShadow = getShadow( directionalShadowMap[ 1 ], directionalLightShadows[ 1 ].shadowMapSize, directionalLightShadows[ 1 ].shadowIntensity, directionalLightShadows[ 1 ].shadowBias, directionalLightShadows[ 1 ].shadowRadius, vDirectionalShadowCoord[ 1 ] );
	#endif
	#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 2
	// far cascade (terrain + every tree out to the horizon) takes over where the wide cascade ends
	if ( receiveShadow ) {
		vec3 c0 = vDirectionalShadowCoord[ 0 ].xyz / vDirectionalShadowCoord[ 0 ].w;
		float e0 = min( min( c0.x, 1.0 - c0.x ), min( c0.y, 1.0 - c0.y ) );
		float useFar = 1.0 - smoothstep( 0.0, 0.06, e0 );
		if ( useFar > 0.0 ) detailShadow *= mix( 1.0, getShadow( directionalShadowMap[ 2 ], directionalLightShadows[ 2 ].shadowMapSize, directionalLightShadows[ 2 ].shadowIntensity, directionalLightShadows[ 2 ].shadowBias, directionalLightShadows[ 2 ].shadowRadius, vDirectionalShadowCoord[ 2 ] ), useFar );
	}
	#endif
	#ifdef USE_FOG
	detailShadow *= cloudShadow( cameraPosition + ( vec4( vFogView, 0.0 ) * viewMatrix ).xyz );
	#endif
	DirectionalLight directionalLight;`).replace(b, b + `
		#if UNROLLED_LOOP_INDEX == 0
		directLight.color *= detailShadow;
		#endif`);
}
