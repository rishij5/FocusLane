export const FINAL_FRAG = /* glsl */`
    precision highp float;
    uniform sampler2D tDiffuse, tDepth; uniform vec2 uSun, uRes; uniform float uSunOn, uAspect, uHood, uRain, uTime, uNear, uFar, uSharp; varying vec2 vUv;
    #include <tonemapping_pars_fragment>
    #include <colorspace_pars_fragment>
    vec3 safeC(vec3 c){ if (!(c.r == c.r && c.g == c.g && c.b == c.b)) return vec3(0.0); return min(c, vec3(60.0)); }
    vec3 toOut(vec3 c){
      vec4 o = vec4(c, 1.0);
      #if defined( ACES_FILMIC_TONE_MAPPING )
        o.rgb = ACESFilmicToneMapping(o.rgb);
      #elif defined( AGX_TONE_MAPPING )
        o.rgb = AgXToneMapping(o.rgb);
      #elif defined( NEUTRAL_TONE_MAPPING )
        o.rgb = NeutralToneMapping(o.rgb);
      #elif defined( LINEAR_TONE_MAPPING )
        o.rgb = LinearToneMapping(o.rgb);
      #endif
      #ifdef SRGB_TRANSFER
        o = sRGBTransferOETF(o);
      #endif
      return o.rgb;
    }
    float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453); }
    float vn(vec2 p){ vec2 i=floor(p), f=fract(p); vec2 u=f*f*(3.0-2.0*f); return mix(mix(h21(i),h21(i+vec2(1,0)),u.x), mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),u.x), u.y); }
    vec3 lensCol(){
      vec2 uv = vUv;
      // only the glass: in the driver's view anything closer than ~2.5 m is the cabin
      float glass = 0.0;
      if (uHood > 0.5) { float zd = texture2D(tDepth, vUv).x * 2.0 - 1.0;
        float viewZ = 2.0 * uNear * uFar / (uFar + uNear - zd * (uFar - uNear)); glass = smoothstep(1.6, 2.6, viewZ); }
      // raindrops on the windshield (driver view): beads that refract the scene behind them
      float dropMask = 0.0, dropEdge = 0.0; vec2 dropOff = vec2(0.0);
      if (uHood > 0.5 && uRain > 0.01) {
        for (int L = 0; L < 2; L++) {
          float sc = L == 0 ? 22.0 : 40.0;
          vec2 g = vec2(uv.x * uAspect, uv.y) * sc; vec2 id = floor(g), f = fract(g) - 0.5;
          float r = h21(id + float(L) * 7.1);
          if (r < uRain * 0.55) {
            vec2 c = (vec2(h21(id + 1.3), h21(id + 4.7)) - 0.5) * 0.6;
            c.y -= fract(uTime * (0.02 + r * 0.06) + r) * 0.4 * step(0.8, r);
            float d = length(f - c), rad = 0.12 + 0.18 * h21(id + 9.1);
            float m = smoothstep(rad, rad * 0.8, d);
            dropMask = max(dropMask, m); dropOff += (f - c) / rad * m * 0.012 / (float(L) + 1.0);
            dropEdge = max(dropEdge, m * smoothstep(rad * 0.5, rad * 0.95, d));
          }
        }
      }
      dropMask *= glass; dropOff *= glass;
      dropEdge *= glass;
      vec3 col = safeC(texture2D(tDiffuse, uv - dropOff * 3.0).rgb);     // each bead shows a flipped, shrunk view of what's behind it
      col *= 1.0 - dropEdge * 0.35;                                // darker rim
      col += dropMask * 0.04 * smoothstep(0.6, 1.0, 1.0 - length(dropOff) * 60.0);
      if (uSunOn > 0.0) {
        // is the sun disc actually visible (not behind a hill, tree or cloud)? sample the HDR image there
        float vis = 0.0;
        for (int i = 0; i < 5; i++) { vec2 o = vec2(float(i - 2) * 0.004, float(i - 2) * 0.004 * uAspect * 0.0 ); vis += smoothstep(3.0, 12.0, dot(texture2D(tDiffuse, uSun + o).rgb, vec3(0.3,0.59,0.11))); }
        vis = vis / 5.0 * uSunOn;
        vec2 sv = vec2((uv.x - uSun.x) * uAspect, uv.y - uSun.y);
        float glare = exp(-length(sv) * 7.0) * 0.35 + exp(-length(sv) * 2.2) * 0.06;
        // ghosts along the line through the screen centre
        vec2 axis = vec2(0.5) - uSun; vec3 gh = vec3(0.0);
        for (int i = 0; i < 5; i++) {
          float k = float(i) * 0.38 + 0.35; vec2 gp = uSun + axis * k * 2.0;
          float rr = 0.02 + 0.03 * fract(k * 3.7);
          float d = length(vec2((uv.x - gp.x) * uAspect, uv.y - gp.y));
          vec3 tint = mix(vec3(0.6, 0.9, 1.0), vec3(1.0, 0.7, 0.5), fract(k * 1.9));
          gh += tint * smoothstep(rr, rr * 0.6, d) * 0.035 + tint * smoothstep(rr * 2.5, rr * 2.2, d) * smoothstep(rr * 2.0, rr * 2.4, d) * 0.03;
        }
        // streak
        float streak = exp(-abs(sv.y) * 160.0) * exp(-abs(sv.x) * 2.5) * 0.12;
        vec3 sunTint = vec3(1.0, 0.92, 0.78);
        col += (sunTint * (glare + streak) + gh) * vis * 3.0;
        // grimy windshield lights up when facing the sun
        if (uHood > 0.5) {
          float dust = smoothstep(0.55, 0.9, vn(uv * vec2(uAspect, 1.0) * 9.0)) * 0.5 + smoothstep(0.7, 0.95, vn(uv * 60.0)) * 0.6 + vn(uv * vec2(uAspect, 1.0) * 2.0) * 0.15;
          float wipe = smoothstep(0.42, 0.38, length(vec2((uv.x - 0.5) * 1.3, uv.y + 0.35)));   // wiper arc is cleaner
          col += sunTint * dust * glass * (1.0 - wipe * 0.6) * (exp(-length(sv) * 2.0) * 0.9 + 0.08) * vis * 1.6;
        }
      }
      return col;
    }

    void main(){
      vec3 c = toOut(lensCol());
      if (uSharp > 0.0) {   // sharpen after TAA only (neighbours tone-mapped too)
        vec2 px = 1.0 / uRes;
        vec3 nb = toOut(safeC(texture2D(tDiffuse, vUv + vec2(px.x,0.0)).rgb)) + toOut(safeC(texture2D(tDiffuse, vUv - vec2(px.x,0.0)).rgb))
                + toOut(safeC(texture2D(tDiffuse, vUv + vec2(0.0,px.y)).rgb)) + toOut(safeC(texture2D(tDiffuse, vUv - vec2(0.0,px.y)).rgb));
        c = clamp(c + (c - nb*0.25) * uSharp, 0.0, 1.0);
      }
      c = mix(c, c*c*(3.0-2.0*c), 0.07);
      float l = dot(c, vec3(0.299,0.587,0.114));
      c += mix(vec3(-0.010,0.0,0.018), vec3(0.018,0.008,-0.012), smoothstep(0.15,0.8,l));
      vec2 q = vUv - 0.5; c *= 1.0 - dot(q,q)*0.6;
      float n = fract(sin(dot(vUv*uRes + fract(uTime)*91.7, vec2(12.9898,78.233)))*43758.5453);
      c += (n-0.5)*0.022;
      gl_FragColor = vec4(c, 1.0);
    }`;
