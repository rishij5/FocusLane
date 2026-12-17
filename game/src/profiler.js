import * as THREE from 'three';
// Built-in performance profiler. Press P (or the "Perf" button) to show it.
// GPU time per pass comes from EXT_disjoint_timer_query_webgl2 when the browser offers it;
// CPU time per stage is measured with performance.now(). "Run test" flips features off one at a
// time and reports how much each one costs, as copyable text.
export function createProfiler(renderer, info) {
  const gl = renderer.getContext();
  let ext = null;
  try { ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'); } catch (e) {}
  const P = { on: false, gpuOK: !!ext, label: null, frame: 0 };
  const pool = [], pending = [];
  let active = null, frameQ = [];
  const gpu = {}, cpu = {}, cnt = {};
  const ema = (o, k, v, a = 0.1) => { o[k] = o[k] === undefined ? v : o[k] + (v - o[k]) * a; };
  let lastCalls = 0, lastTris = 0;
  renderer.info.autoReset = false;

  function closeSeg() {
    const ri = renderer.info.render;
    if (P.label) {
      const c = cnt[P.label] || (cnt[P.label] = { calls: 0, tris: 0 });
      c._calls = (c._calls || 0) + ri.calls - lastCalls; c._tris = (c._tris || 0) + ri.triangles - lastTris;
    }
    lastCalls = ri.calls; lastTris = ri.triangles;
    if (active) { gl.endQuery(ext.TIME_ELAPSED_EXT); frameQ.push(active); active = null; }
  }
  P.mark = (label) => {
    if (!P.on) return;
    closeSeg();
    P.label = label;
    if (ext && label) { const q = pool.pop() || gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); active = { q, label }; }
  };
  P.beginFrame = () => {
    if (!P.on) return;
    renderer.info.reset(); lastCalls = 0; lastTris = 0; P.label = null;
    for (const k in cnt) { cnt[k]._calls = 0; cnt[k]._tris = 0; }
  };
  P.endFrame = () => {
    if (!P.on) return;
    P.mark(null);
    for (const k in cnt) { ema(cnt[k], 'calls', cnt[k]._calls, 0.2); ema(cnt[k], 'tris', cnt[k]._tris, 0.2); }
    if (frameQ.length) pending.push(frameQ); frameQ = [];
    // collect finished frames (results arrive a few frames late)
    while (pending.length) {
      const f = pending[0];
      const last = f[f.length - 1].q;
      if (!gl.getQueryParameter(last, gl.QUERY_RESULT_AVAILABLE)) break;
      pending.shift();
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
      const sums = {};
      for (const { q, label } of f) { if (!disjoint) sums[label] = (sums[label] || 0) + gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6; pool.push(q); }
      if (!disjoint) for (const k in sums) ema(gpu, k, sums[k]);
      if (pending.length > 8) { for (const g of pending.splice(0, pending.length - 8)) for (const { q } of g) pool.push(q); }
    }
  };
  // CPU timing of a stage
  P.t = (label, fn) => {
    if (!P.on) return fn();
    const t0 = performance.now(); const r = fn(); ema(cpu, label, performance.now() - t0); return r;
  };
  // wrap an object's render() so its GPU work is labelled
  P.wrap = (obj, label, method = 'render') => {
    const orig = obj[method].bind(obj);
    obj[method] = (...a) => { if (P.on) P.mark(label); return orig(...a); };
  };
  // shadow maps render inside whichever scene render runs first: label them separately
  {
    const sm = renderer.shadowMap, orig = sm.render.bind(sm);
    sm.render = (...a) => {
      if (!P.on) return orig(...a);
      const prev = P.label; const before = renderer.info.render.calls;
      P.mark('shadows'); orig(...a); P.mark(prev);
      return undefined;
    };
  }

  // ---------- overlay ----------
  const el = document.createElement('div');
  el.id = 'perf';
  el.style.cssText = 'position:fixed;left:12px;top:12px;z-index:20;display:none;width:min(430px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;background:rgba(8,10,16,.86);border:1px solid rgba(255,255,255,.16);border-radius:12px;padding:10px 12px;font:12px/1.35 ui-monospace,Menlo,Consolas,monospace;color:#f3eee6;pointer-events:auto';
  el.innerHTML = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px"><button data-a="test">Run test (~25 s)</button><button data-a="copy">Copy report</button><button data-a="close">Close (P)</button></div><pre id="perftxt" style="margin:0;white-space:pre-wrap"></pre>';
  for (const b of el.querySelectorAll('button')) b.style.cssText = 'font:12px system-ui;padding:5px 10px;min-height:0;border-radius:8px;background:rgba(255,255,255,.1);color:#fff;border:1px solid rgba(255,255,255,.2);cursor:pointer';
  document.body.appendChild(el);
  const txt = el.querySelector('#perftxt');
  let frameMs = 16, cpuFrame = 0, testReport = '';
  P.frameTime = (ms, cpuMs) => { ema(P, '_f', ms, 0.05); frameMs = P._f; ema(P, '_c', cpuMs, 0.05); cpuFrame = P._c; };
  P.report = () => {
    const I = info();
    const lines = [];
    lines.push(`GPU: ${I.gpu || 'unknown'}`);
    lines.push(`${I.mode} · ${I.w}x${I.h} render (${I.res}) · ${(1000 / frameMs).toFixed(1)} fps · ${frameMs.toFixed(1)} ms/frame`);
    lines.push(`CPU (JS) per frame: ${cpuFrame.toFixed(1)} ms` + (P.gpuOK ? '' : '   [GPU timers not available in this browser]'));
    const ck = Object.keys(cpu).sort((a, b) => cpu[b] - cpu[a]);
    lines.push('');
    lines.push('CPU stage          ms');
    for (const k of ck) lines.push(`  ${k.padEnd(16)} ${cpu[k].toFixed(2).padStart(6)}`);
    lines.push('');
    lines.push('GPU pass           ms   draws   tris');
    const keys = [...new Set([...Object.keys(gpu), ...Object.keys(cnt)])];
    let tot = 0;
    keys.sort((a, b) => (gpu[b] || 0) - (gpu[a] || 0));
    for (const k of keys) {
      const g = gpu[k]; if (g) tot += g; const c = cnt[k] || {};
      lines.push(`  ${k.padEnd(14)} ${g === undefined ? '    --' : g.toFixed(2).padStart(6)} ${String(Math.round(c.calls || 0)).padStart(6)} ${fmtT(c.tris || 0).padStart(7)}`);
    }
    if (P.gpuOK) lines.push(`  ${'total'.padEnd(14)} ${tot.toFixed(2).padStart(6)}`);
    if (testReport) { lines.push(''); lines.push(testReport); }
    return lines.join('\n');
  };
  const fmtT = (n) => n > 1e6 ? (n / 1e6).toFixed(2) + 'M' : n > 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n));
  let uiT = 0;
  P.ui = (now) => { if (!P.on || now - uiT < 500) return; uiT = now; txt.textContent = P.report(); };
  P.toggle = (v) => {
    P.on = v === undefined ? !P.on : v; el.style.display = P.on ? 'block' : 'none';
    if (!P.on) { if (active) { gl.endQuery(ext.TIME_ELAPSED_EXT); active = null; } frameQ = []; }
  };

  // ---------- automatic A/B test ----------
  // ---------- exact GPU cost per item: draw ONLY that item into a scratch target, timed on the GPU ----------
  P.items = null; P.itemCtx = null;
  let job = null, scratch = null;
  P.afterFrame = () => {
    if (!job) return;
    // collect finished results
    for (let i = job.pend.length - 1; i >= 0; i--) {
      const [q, k] = job.pend[i];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) continue;
      if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) job.res[k].push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
      pool.push(q); job.pend.splice(i, 1);
    }
    if (job.frames <= 0) { if (!job.pend.length || performance.now() > job.deadline) { const j = job; job = null; j.done(); } return; }
    job.frames--;
    const { scene, camera } = P.itemCtx;
    const [w, h] = P.itemCtx.size ? P.itemCtx.size() : [renderer.domElement.width, renderer.domElement.height];
    if (!scratch) scratch = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType });
    if (scratch.width !== w || scratch.height !== h) scratch.setSize(w, h);
    const sm = renderer.shadowMap.autoUpdate; renderer.shadowMap.autoUpdate = false;
    const prevOn = P.on; P.on = false;   // keep the frame profiler's own markers out of this
    const prevRT = renderer.getRenderTarget();
    renderer.setRenderTarget(scratch);
    const tops = scene.children.filter((o) => !o.isLight && o.type !== 'Object3D');
    const vis = tops.map((o) => o.visible);
    for (const [k, objs] of job.cats) {
      const keep = new Set(objs.filter(Boolean));
      if (!k.startsWith('everything')) tops.forEach((o) => { o.visible = keep.has(o) && vis[tops.indexOf(o)]; });
      renderer.setRenderTarget(k === 'everything (real target)' ? P.itemCtx.realRT : scratch);
      renderer.clear();
      const q = pool.pop() || gl.createQuery();
      gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      renderer.render(scene, camera);
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      job.pend.push([q, k]);
      tops.forEach((o, i) => { o.visible = vis[i]; });
    }
    renderer.setRenderTarget(prevRT);
    P.on = prevOn; renderer.shadowMap.autoUpdate = sm;
  };
  P.measureItems = (frames = 24) => new Promise((done) => {
    if (!ext || !P.items) return done(null);
    const cats = [['everything', []], ['everything (real target)', []], ...P.items()];
    const res = {}; for (const [k] of cats) res[k] = [];
    job = { cats, res, pend: [], frames, deadline: performance.now() + 15000, done: () => done(res) };
  });
  P.experiments = [];   // [{name, on(), off()}] filled in by main.js
  P.running = false;
  async function measure(sec) {
    const samples = []; let prev = performance.now();
    const end = prev + sec * 1000;
    while (performance.now() < end) { await new Promise((r) => requestAnimationFrame(r)); const n = performance.now(); samples.push(n - prev); prev = n; }
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)];   // median frame time
  }
  P.runTest = async () => {
    if (P.running) return; P.running = true;
    const out = ['Performance test'];
    testReport = 'running test… keep this tab in front and don\'t touch anything';
    txt.textContent = P.report();
    try { const b = navigator.getBattery && await navigator.getBattery(); if (b) out.push(`  power: ${b.charging ? 'plugged in' : 'ON BATTERY'} (${Math.round(b.level * 100)}%)`); } catch (e) {}
    await measure(1.5);
    const base = await measure(2.5);
    out.push(`  ${'baseline'.padEnd(28)} ${base.toFixed(1).padStart(6)} ms  ${(1000 / base).toFixed(1).padStart(5)} fps`);
    // exact per-item GPU time (independent of throttling noise)
    testReport = 'running test… timing each item on the GPU'; txt.textContent = P.report();
    const items = await P.measureItems(24);
    if (items) {
      const med = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : NaN; };
      out.push('');
      out.push('GPU time per item (main view only, no shadows/effects; median of 24 frames)');
      const all = med(items.everything); let sum = 0;
      const rows = Object.keys(items).filter((k) => !k.startsWith('everything')).map((k) => [k, med(items[k])]).sort((a, b) => b[1] - a[1]);
      for (const [k, v] of rows) { sum += v; out.push(`  ${k.padEnd(28)} ${v.toFixed(2).padStart(6)} ms`); }
      out.push(`  ${'(everything together)'.padEnd(28)} ${all.toFixed(2).padStart(6)} ms`);
      out.push(`  ${'(same, into the real target)'.padEnd(28)} ${med(items['everything (real target)']).toFixed(2).padStart(6)} ms`);
      out.push('');
      out.push('Whole-frame checks (median frame time, one thing off at a time)');
    }
    for (const ex of P.experiments.filter((e) => e.long)) {
      testReport = `running test… ${ex.name}`; txt.textContent = P.report();
      ex.on();
      await measure(1.5);
      const m = await measure(4.0);
      ex.off();
      const d = base - m;
      out.push(`  ${ex.name.padEnd(28)} ${m.toFixed(1).padStart(6)} ms  ${(1000 / m).toFixed(1).padStart(5)} fps  saves ${d.toFixed(1).padStart(5)} ms`);
      await measure(0.6);
    }
    const again = await measure(2.5);
    out.push(`  ${'baseline again (drift check)'.padEnd(28)} ${again.toFixed(1).padStart(6)} ms  ${(1000 / again).toFixed(1).padStart(5)} fps`);
    if (Math.abs(again - base) > base * 0.15) out.push('  ! frame time drifted during the test (power/thermal throttling?) - rows are unreliable');
    const mm = (out.find((l) => l.includes('CPU only')) || '').match(/CPU only\)\s+([\d.]+)/), cpuOnly = mm ? +mm[1] : 0;
    if (cpuOnly > 30 && cpuOnly < 36) out.push('  ! even with nothing drawn the browser runs at 30 fps: Chrome Energy Saver (or a 30 Hz display mode) is capping it');
    testReport = out.join('\n');
    P.running = false;
    txt.textContent = P.report();
  };
  el.onclick = async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.a === 'close') P.toggle(false);
    if (b.dataset.a === 'test') P.runTest();
    if (b.dataset.a === 'copy') {
      const t = P.report();
      try { await navigator.clipboard.writeText(t); b.textContent = 'Copied'; }
      catch (err) { const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); b.textContent = 'Copied'; } catch (e2) { b.textContent = 'Copy failed: select the text'; } ta.remove(); }
      setTimeout(() => { b.textContent = 'Copy report'; }, 1500);
    }
  };
  addEventListener('keydown', (e) => { if ((e.key === 'p' || e.key === 'P') && !e.ctrlKey && !e.metaKey) P.toggle(); });
  return P;
}
