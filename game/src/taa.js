import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

// Temporal anti-aliasing: sub-pixel camera jitter + depth-based reprojection of last frame's result,
// with neighbourhood clamping (YCoCg) to reject stale history. Smooths shimmering leaves/grass and
// lets dithered LOD fades resolve into soft cross-fades.
const HALTON = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };

const cu2b = (t) => t.copy.material.uniforms.uBlur.value;
export class TAAPass extends Pass {
  constructor(camera, depthSource) {
    super();
    this.camera = camera; this.frame = 0; this.reset = true; this.depthSource = depthSource;
    this.prevVP = new THREE.Matrix4(); this.curVP = new THREE.Matrix4(); this.unjProj = new THREE.Matrix4(); this.curVPu = new THREE.Matrix4(); this.prevVPu = new THREE.Matrix4();
    const opts = { type: THREE.HalfFloatType, depthBuffer: false };
    this.rtA = new THREE.WebGLRenderTarget(1, 1, opts); this.rtB = new THREE.WebGLRenderTarget(1, 1, opts);
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        tCur: { value: null }, tHist: { value: null }, tDepth: { value: null },
        uInvVP: { value: new THREE.Matrix4() }, uPrevVP: { value: new THREE.Matrix4() }, uCurVPu: { value: new THREE.Matrix4() },
        uRes: { value: new THREE.Vector2(1, 1) }, uReset: { value: 1 },
        tVel: { value: null }, uDyn: { value: 0 },
        uInRes: { value: new THREE.Vector2(1, 1) }, uUp: { value: 0 }, uJit: { value: new THREE.Vector2() },
      },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: /* glsl */`
        uniform sampler2D tCur, tHist, tDepth, tVel; uniform mat4 uInvVP, uPrevVP, uCurVPu; uniform vec2 uRes, uInRes, uJit; uniform float uReset, uDyn, uUp;
        varying vec2 vUv;
        vec3 toY(vec3 c){ return vec3(0.25*c.r + 0.5*c.g + 0.25*c.b, 0.5*c.r - 0.5*c.b, -0.25*c.r + 0.5*c.g - 0.25*c.b); }
        vec3 fromY(vec3 y){ return vec3(y.x + y.y - y.z, y.x + y.z, y.x - y.y - y.z); }
        // firefly / NaN guard on the raw scene colour (keeps stray highlights out of the history)
        vec3 cur3(vec2 uv){ vec3 c = texture2D(tCur, uv).rgb; if (!(c.r==c.r && c.g==c.g && c.b==c.b)) return vec3(0.0); float l = max(max(c.r,c.g),c.b); return l > 6.0 ? c * (6.0 / l) : c; }
        // 5-tap Catmull-Rom history fetch: keeps the accumulated image sharp instead of re-blurring it every frame
        vec3 histCR(vec2 uv){
          vec2 sp = uv * uRes, tc = floor(sp - 0.5) + 0.5, f = sp - tc;
          vec2 w0 = f*(-0.5 + f*(1.0 - 0.5*f)), w1 = 1.0 + f*f*(-2.5 + 1.5*f), w2 = f*(0.5 + f*(2.0 - 1.5*f)), w3 = f*f*(-0.5 + 0.5*f);
          vec2 w12 = w1 + w2, o12 = w2 / w12;
          vec2 t0 = (tc - 1.0) / uRes, t3 = (tc + 2.0) / uRes, t12 = (tc + o12) / uRes;
          vec3 r = texture2D(tHist, vec2(t12.x, t0.y)).rgb * w12.x * w0.y
                 + texture2D(tHist, vec2(t0.x, t12.y)).rgb * w0.x * w12.y
                 + texture2D(tHist, t12).rgb * w12.x * w12.y
                 + texture2D(tHist, vec2(t3.x, t12.y)).rgb * w3.x * w12.y
                 + texture2D(tHist, vec2(t12.x, t3.y)).rgb * w12.x * w3.y;
          float ws = w12.x*w0.y + w0.x*w12.y + w12.x*w12.y + w3.x*w12.y + w12.x*w3.y;
          return max(r / ws, 0.0);
        }
        void main(){
          // where this output pixel's (unjittered) scene point landed in the jittered, possibly smaller input frame
          vec2 suv = vUv + uJit;
          vec3 curB = cur3(suv);                                   // bilinear current colour
          if (uReset > 0.5) { gl_FragColor = vec4(curB, 1.0); return; }
          float d = texture2D(tDepth, suv).x;
          vec4 clip = vec4(suv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
          vec4 w = uInvVP * clip; w /= w.w;
          vec4 cu = uCurVPu * vec4(w.xyz, 1.0), pc = uPrevVP * vec4(w.xyz, 1.0);
          vec2 mv = (cu.xy / cu.w - pc.xy / pc.w) * 0.5;
          if (uDyn > 0.5) { vec4 vv = texture2D(tVel, suv); if (vv.a > 0.5) mv = vv.xy; }
          vec2 puv = vUv - mv;
          // nearest real input sample, and how close it sits to this output pixel (upscaling confidence)
          vec2 ipx = 1.0 / uInRes;
          vec2 q = suv * uInRes - 0.5, n = floor(q + 0.5), dd = q - n;
          vec2 cuv = (n + 0.5) * ipx;
          vec3 cur = uUp > 0.5 ? cur3(cuv) : curB;
          float conf = uUp > 0.5 ? exp(-dot(dd, dd) * 5.0) : 1.0;
          vec3 m1 = vec3(0.0), m2 = vec3(0.0), mn = vec3(1e9), mx = vec3(-1e9);
          vec2 nc = uUp > 0.5 ? cuv : vUv;
          for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
            vec3 c = toY(cur3(nc + vec2(float(x), float(y)) * ipx));
            m1 += c; m2 += c * c; mn = min(mn, c); mx = max(mx, c);
          }
          m1 /= 9.0; vec3 sig = sqrt(max(m2 / 9.0 - m1 * m1, 0.0));
          float gam = uUp > 0.5 ? 1.5 : 1.25;
          vec3 lo = max(mn, m1 - gam * sig), hi = min(mx, m1 + gam * sig);
          vec3 hist = toY(histCR(puv));
          hist = clamp(hist, lo, hi);
          float vel = length((puv - vUv) * uRes);
          float a = mix(0.08, 0.22, clamp(vel / 24.0, 0.0, 1.0));
          if (uUp > 0.5) a = clamp(a * conf * 1.6, 0.03, 0.5);
          if (puv.x < 0.0 || puv.y < 0.0 || puv.x > 1.0 || puv.y > 1.0) { gl_FragColor = vec4(curB, 1.0); return; }
          gl_FragColor = vec4(fromY(mix(hist, toY(cur), a)), 1.0);
        }`,
    });
    this.quad = new FullScreenQuad(this.mat);
    // output stage doubles as camera/object motion blur (short shutter, only where things really move)
    this.copy = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { t: { value: null }, tDepth: { value: null }, tVel: { value: null }, uDyn: { value: 0 }, uInvVP: { value: new THREE.Matrix4() }, uPrevVP: { value: new THREE.Matrix4() }, uCurVPu: { value: new THREE.Matrix4() }, uRes: { value: new THREE.Vector2(1, 1) }, uBlur: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `uniform sampler2D t, tDepth, tVel; uniform mat4 uInvVP, uPrevVP, uCurVPu; uniform vec2 uRes; uniform float uBlur, uDyn; varying vec2 vUv;
        void main(){
          vec4 c0 = texture2D(t, vUv);
          if (uBlur <= 0.0) { gl_FragColor = c0; return; }
          float d = texture2D(tDepth, vUv).x;
          vec4 w = uInvVP * vec4(vUv*2.0-1.0, d*2.0-1.0, 1.0); w /= w.w;
          vec4 cu = uCurVPu * vec4(w.xyz,1.0), pc = uPrevVP * vec4(w.xyz,1.0);
          vec2 mv = (cu.xy/cu.w - pc.xy/pc.w) * 0.5;
          if (uDyn > 0.5) { vec4 vv = texture2D(tVel, vUv); if (vv.a > 0.5) mv = vv.xy; }
          if (d > 0.99999) mv *= 0.0;                           // sky: no blur
          vec2 m = mv * uBlur; float lp = length(m * uRes);
          if (lp < 0.75) { gl_FragColor = c0; return; }
          m *= min(1.0, 28.0 / lp);
          vec3 acc = c0.rgb; float n = 1.0;
          for (int i = 1; i <= 6; i++) { float f = float(i) / 6.0 - 0.5; vec2 uv = vUv - m * f; acc += texture2D(t, uv).rgb; n += 1.0; }
          gl_FragColor = vec4(acc / n, 1.0);
        }`,
    }));
  }
  // moving objects (player car, traffic): drawn into a motion-vector buffer each frame
  setDynamic(scene, getRoots, layer) {
    const vm = new THREE.ShaderMaterial({
      uniforms: { uPrevModel: { value: new THREE.Matrix4() }, uPrevVP: { value: new THREE.Matrix4() }, uCurVPu: { value: new THREE.Matrix4() } },
      vertexShader: `uniform mat4 uPrevModel, uPrevVP, uCurVPu; varying vec4 vC; varying vec4 vP;
        void main(){ vec4 wp = modelMatrix * vec4(position, 1.0); vC = uCurVPu * wp; vP = uPrevVP * uPrevModel * vec4(position, 1.0); gl_Position = projectionMatrix * viewMatrix * wp; }`,
      fragmentShader: `varying vec4 vC; varying vec4 vP; void main(){ gl_FragColor = vec4((vC.xy / vC.w - vP.xy / vP.w) * 0.5, 0.0, 1.0); }`,
    });
    const hook = function () { vm.uniforms.uPrevModel.value.copy(this.userData.prevMW || this.matrixWorld); vm.uniformsNeedUpdate = true; };
    this.dyn = { scene, getRoots, layer, vm, hook, cam: new THREE.PerspectiveCamera() };
    this.velRT = new THREE.WebGLRenderTarget(this.rtA.width, this.rtA.height, { type: THREE.HalfFloatType, depthBuffer: true });
    this.mat.uniforms.tVel.value = this.velRT.texture;
  }
  // input (render) resolution, set by the composer
  setSize(w, h) {
    this.inW = w; this.inH = h;
    if (this.velRT) this.velRT.setSize(w, h);
    this.mat.uniforms.uInRes.value.set(w, h);
    this.applyOut(); this.reset = true;
  }
  // output resolution: larger than the input = temporal upscaling (like FSR 2: jittered low-res frames build a sharp full-res image)
  setOutput(W, H) { this.outW = W; this.outH = H; this.applyOut(); this.reset = true; }
  applyOut() {
    const W = this.outW || this.inW, H = this.outH || this.inH;
    this.up = W > this.inW * 1.05;
    const w = this.up ? W : this.inW, h = this.up ? H : this.inH;
    this.rtA.setSize(w, h); this.rtB.setSize(w, h);
    this.mat.uniforms.uRes.value.set(w, h); this.mat.uniforms.uUp.value = this.up ? 1 : 0;
    this.copy.material.uniforms.uRes.value.set(w, h);
  }
  // call before rendering: jitter the projection by a sub-pixel Halton offset
  jitter(w, h) {
    const c = this.camera;
    c.updateProjectionMatrix();
    this.unjProj.copy(c.projectionMatrix);
    this.frame = (this.frame + 1) % (this.up ? 16 : 8);
    // upscaling needs samples spread over the whole input pixel; plain TAA uses a tighter pattern
    const k = this.up ? 2.0 : 1.0;
    const jx = (HALTON(this.frame + 1, 2) - 0.5) * k / w, jy = (HALTON(this.frame + 1, 3) - 0.5) * k / h;
    c.projectionMatrix.elements[8] += jx; c.projectionMatrix.elements[9] += jy;
    c.projectionMatrixInverse.copy(c.projectionMatrix).invert();
    // measure the actual image shift (uv) the jitter causes, so the resolve can undo it exactly
    if (this.up) {
      const p = new THREE.Vector3(0, 0, -50).applyMatrix4(c.matrixWorld);
      const vp = p.clone().applyMatrix4(c.matrixWorldInverse);
      const a = vp.clone().applyMatrix4(c.projectionMatrix), b = vp.clone().applyMatrix4(this.unjProj);
      this.mat.uniforms.uJit.value.set((a.x - b.x) * 0.5, (a.y - b.y) * 0.5);
    } else this.mat.uniforms.uJit.value.set(0, 0);
  }
  render(renderer, writeBuffer, readBuffer) {
    const c = this.camera, u = this.mat.uniforms;
    u.tDepth.value = this.depthSource();
    c.updateMatrixWorld();
    this.curVP.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
    this.curVPu.multiplyMatrices(this.unjProj, c.matrixWorldInverse);
    u.uInvVP.value.copy(this.curVP).invert();
    u.uCurVPu.value.copy(this.curVPu);
    u.uPrevVP.value.copy(this.prevVPu);
    u.tCur.value = readBuffer.texture; u.tHist.value = this.rtB.texture; u.uReset.value = this.reset ? 1 : 0;
    const D = this.dyn;
    u.uDyn.value = 0;
    if (D) {
      const roots = D.getRoots().filter((r) => r && r.visible);
      const meshes = [];
      for (const r of roots) { r.updateMatrixWorld(); r.traverse((o) => { if (o.isMesh && o.layers.isEnabled(D.layer)) { if (o.onBeforeRender !== D.hook) o.onBeforeRender = D.hook; meshes.push(o); } }); }
      if (meshes.length) {
        D.vm.uniforms.uPrevVP.value.copy(this.prevVPu); D.vm.uniforms.uCurVPu.value.copy(this.curVPu);
        const cam = D.cam; cam.copy(c); cam.projectionMatrix.copy(c.projectionMatrix); cam.layers.set(D.layer);
        const sc = D.scene, ov = sc.overrideMaterial, bg = sc.background, fg = sc.fog, cc = renderer.getClearColor(new THREE.Color()), ca = renderer.getClearAlpha();
        sc.overrideMaterial = D.vm; sc.background = null; sc.fog = null;
        const sm = renderer.shadowMap.autoUpdate; renderer.shadowMap.autoUpdate = false;
        renderer.setRenderTarget(this.velRT); renderer.setClearColor(0x000000, 0); renderer.clear(); renderer.render(sc, cam);
        renderer.shadowMap.autoUpdate = sm;
        sc.overrideMaterial = ov; sc.background = bg; sc.fog = fg; renderer.setClearColor(cc, ca);
        u.uDyn.value = this.reset ? 0 : 1;
      }
      for (const m of meshes) (m.userData.prevMW || (m.userData.prevMW = new THREE.Matrix4())).copy(m.matrixWorld);
    }
    renderer.setRenderTarget(this.rtA); this.quad.render(renderer);
    { const cu2 = this.copy.material.uniforms; cu2.t.value = this.rtA.texture; cu2.tDepth.value = u.tDepth.value; cu2.tVel.value = this.velRT ? this.velRT.texture : null; cu2.uDyn.value = u.uDyn.value;
      cu2.uInvVP.value.copy(u.uInvVP.value); cu2.uPrevVP.value.copy(this.prevVPu); cu2.uCurVPu.value.copy(this.curVPu); cu2.uRes.value.copy(u.uRes.value); cu2.uBlur.value = this.reset ? 0 : (this.blurAmount || 0); }
    // no motion blur and nothing between TAA and the final pass: skip the copy, the final pass reads rtA directly
    this.direct = !!this.allowDirect && !this.renderToScreen && !(cu2b(this) > 0);
    this.needsSwap = !this.direct;
    if (this.direct) this.outTex = this.rtA.texture;
    else { renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer); this.copy.render(renderer); }
    [this.rtA, this.rtB] = [this.rtB, this.rtA];
    this.prevVP.copy(this.curVP); this.prevVPu.copy(this.curVPu); this.reset = false;
  }
}
