// Procedural soundscape (Web Audio, no sample files): engine, tyre roar on chip seal, wind, rain,
// cicadas by day, crickets at night, songbirds in the morning, and a whoosh for each passing car.
export class Sound {
  constructor() { this.ctx = null; this.on = false; this.vol = 0.7; }
  start() {
    if (this.ctx) { this.ctx.resume(); this.on = true; return; }
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
    const c = this.ctx = new AC(); this.on = true;
    const noise = (sec, pink) => {
      const b = c.createBuffer(1, c.sampleRate * sec, c.sampleRate), d = b.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < d.length; i++) { const w = Math.random() * 2 - 1; if (pink) { b0 = 0.99765 * b0 + w * 0.099; b1 = 0.963 * b1 + w * 0.2965; b2 = 0.57 * b2 + w * 1.0527; d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.2; } else d[i] = w; }
      return b;
    };
    const loop = (buf) => { const s = c.createBufferSource(); s.buffer = buf; s.loop = true; s.start(); return s; };
    this.master = c.createGain(); this.master.gain.value = 0;
    this.cabin = c.createBiquadFilter(); this.cabin.type = 'lowpass'; this.cabin.frequency.value = 18000;
    this.cabin.connect(this.master); this.master.connect(c.destination);
    const pink = noise(4, true), white = noise(3, false);
    // engine: two detuned saws + sub through a lowpass, gently wobbling
    this.eng = c.createGain(); this.eng.gain.value = 0.0;
    const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 420; lp.Q.value = 0.8;
    this.engOsc = [c.createOscillator(), c.createOscillator(), c.createOscillator()];
    this.engOsc[0].type = 'sawtooth'; this.engOsc[1].type = 'sawtooth'; this.engOsc[2].type = 'sine';
    for (const o of this.engOsc) { o.connect(lp); o.start(); }
    lp.connect(this.eng); this.eng.connect(this.cabin);
    // tyres
    this.tire = c.createGain(); this.tire.gain.value = 0;
    const tb = c.createBiquadFilter(); tb.type = 'bandpass'; tb.frequency.value = 520; tb.Q.value = 0.6;
    const tl = c.createBiquadFilter(); tl.type = 'lowshelf'; tl.frequency.value = 200; tl.gain.value = 6;
    loop(pink).connect(tb); tb.connect(tl); tl.connect(this.tire); this.tire.connect(this.cabin);
    // wind
    this.wind = c.createGain(); this.wind.gain.value = 0;
    this.windF = c.createBiquadFilter(); this.windF.type = 'bandpass'; this.windF.frequency.value = 700; this.windF.Q.value = 0.5;
    loop(pink).connect(this.windF); this.windF.connect(this.wind); this.wind.connect(this.cabin);
    // rain
    this.rain = c.createGain(); this.rain.gain.value = 0;
    const rh = c.createBiquadFilter(); rh.type = 'highpass'; rh.frequency.value = 1800;
    loop(white).connect(rh); rh.connect(this.rain); this.rain.connect(this.cabin);
    // cicadas: narrow band noise, fast tremolo, slow swells
    const mkInsect = (freq, trem, q) => {
      const g = c.createGain(); g.gain.value = 0;
      const bp = c.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = freq; bp.Q.value = q;
      const am = c.createGain(); am.gain.value = 0.5;
      const lfo = c.createOscillator(); lfo.frequency.value = trem; const lg = c.createGain(); lg.gain.value = 0.5; lfo.connect(lg); lg.connect(am.gain); lfo.start();
      loop(white).connect(bp); bp.connect(am); am.connect(g); g.connect(this.cabin);
      return g;
    };
    this.cicada = mkInsect(4600, 42, 6); this.cricket = mkInsect(4200, 28, 18);
    this.birdT = 2; this.t = 0;
  }
  stop() { this.on = false; if (this.master) this.master.gain.setTargetAtTime(0, this.ctx.currentTime, 0.1); }
  chirp(pan) {
    const c = this.ctx, t0 = c.currentTime, o = c.createOscillator(), g = c.createGain(), p = c.createStereoPanner ? c.createStereoPanner() : null;
    o.type = 'sine';
    const base = 2200 + Math.random() * 1800, n = 2 + Math.floor(Math.random() * 4);
    g.gain.setValueAtTime(0, t0);
    for (let i = 0; i < n; i++) {
      const a = t0 + i * 0.16;
      o.frequency.setValueAtTime(base, a); o.frequency.exponentialRampToValueAtTime(base * (1.3 + Math.random() * 0.5), a + 0.09);
      g.gain.linearRampToValueAtTime(0.05, a + 0.02); g.gain.linearRampToValueAtTime(0, a + 0.11);
    }
    o.connect(g); if (p) { p.pan.value = pan; g.connect(p); p.connect(this.cabin); } else g.connect(this.cabin);
    o.start(t0); o.stop(t0 + n * 0.16 + 0.2);
  }
  passBy(pan) {
    if (!this.on) return;
    const c = this.ctx, t0 = c.currentTime, s = c.createBufferSource();
    const b = c.createBuffer(1, c.sampleRate * 2, c.sampleRate), d = b.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    s.buffer = b;
    const f = c.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 0.9; f.frequency.setValueAtTime(1100, t0); f.frequency.exponentialRampToValueAtTime(380, t0 + 1.2);
    const g = c.createGain(); g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(0.5, t0 + 0.35); g.gain.exponentialRampToValueAtTime(0.001, t0 + 1.8);
    const p = c.createStereoPanner ? c.createStereoPanner() : null;
    s.connect(f); f.connect(g);
    if (p) { p.pan.setValueAtTime(pan, t0); p.pan.linearRampToValueAtTime(-pan, t0 + 1.2); g.connect(p); p.connect(this.cabin); } else g.connect(this.cabin);
    s.start(t0); s.stop(t0 + 2);
  }
  // per-frame: speed m/s, inCabin, gust 0..1.5, rain 0..1, sun elevation (deg), season
  update(dt, st) {
    if (!this.ctx || !this.on) return;
    const c = this.ctx, now = c.currentTime, T = (p, v, k = 0.15) => p.setTargetAtTime(v, now, k);
    this.t += dt;
    T(this.master.gain, this.vol);
    T(this.cabin.frequency, st.cabin ? 1400 : 16000, 0.3);
    const sp = st.speed / 27, f0 = 26 + st.speed * 0.95 + Math.sin(this.t * 0.7) * 0.6;
    this.engOsc[0].frequency.setTargetAtTime(f0, now, 0.2); this.engOsc[1].frequency.setTargetAtTime(f0 * 1.007, now, 0.2); this.engOsc[2].frequency.setTargetAtTime(f0 * 0.5, now, 0.2);
    T(this.eng.gain, (st.cabin ? 0.16 : 0.06) * (0.5 + sp * 0.5));
    T(this.tire.gain, (st.cabin ? 0.22 : 0.32) * sp * (1 - st.wet * 0.2) + st.wet * 0.12 * sp);
    T(this.wind.gain, (st.cabin ? 0.06 : 0.22) * sp * sp * (0.6 + st.gust * 0.6) + st.gust * 0.05);
    T(this.windF.frequency, 500 + st.gust * 500 + sp * 200, 0.5);
    T(this.rain.gain, st.rain * (st.cabin ? 0.35 : 0.22), 0.8);
    const day = Math.max(0, Math.min(1, (st.elev - 2) / 10)), night = Math.max(0, Math.min(1, (-st.elev - 2) / 6));
    const warm = st.season === 'summer' ? 1 : st.season === 'spring' || st.season === 'fall' ? 0.45 : 0.05;
    const swell = 0.55 + 0.45 * Math.sin(this.t * 0.21) * Math.sin(this.t * 0.073 + 2.1);
    T(this.cicada.gain, 0.05 * day * warm * swell * (1 - st.rain) * (st.cabin ? 0.4 : 1), 0.8);
    T(this.cricket.gain, 0.035 * night * Math.max(warm, 0.3) * (1 - st.rain) * (st.cabin ? 0.4 : 1), 0.8);
    // birds: busiest in the morning, none at night or in the rain
    this.birdT -= dt;
    if (this.birdT < 0) {
      this.birdT = 2 + Math.random() * 7;
      const morning = st.elev > -2 && st.elev < 25 && st.morning ? 1 : 0.35;
      if (day > 0.2 && st.rain < 0.2 && Math.random() < 0.7 * morning) this.chirp((Math.random() - 0.5) * 1.6);
    }
  }
}
