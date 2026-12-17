// Droplet hydraulic erosion on a heightfield (in place). Grid units = cells, heights in metres.
import { mulberry32 } from './noise.js';

export function erode(H, N, drops, opts = {}) {
  const o = Object.assign({ inertia: 0.06, capacity: 6, minCap: 0.01, deposit: 0.25, erode: 0.35, evaporate: 0.015, gravity: 9, maxSteps: 48, radius: 2, maxErode: 1.2 }, opts);
  const rnd = mulberry32(opts.seed || 99);
  // brush
  const R = o.radius, bOff = [], bW = [];
  let wsum = 0;
  for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) {
    const d = Math.sqrt(x * x + y * y); if (d > R) continue;
    const w = 1 - d / R; bOff.push([x, y]); bW.push(w); wsum += w;
  }
  for (let i = 0; i < bW.length; i++) bW[i] /= wsum;

  const hg = (px, py) => {
    const ix = Math.floor(px), iy = Math.floor(py), fx = px - ix, fy = py - iy, i = iy * N + ix;
    const a = H[i], b = H[i + 1], c = H[i + N], d = H[i + N + 1];
    return { h: a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy,
             gx: (b - a) * (1 - fy) + (d - c) * fy, gy: (c - a) * (1 - fx) + (d - b) * fx };
  };
  for (let n = 0; n < drops; n++) {
    let px = 2 + rnd() * (N - 5), py = 2 + rnd() * (N - 5), dx = 0, dy = 0, sp = 1, water = 1, sed = 0;
    for (let s = 0; s < o.maxSteps; s++) {
      const ix = Math.floor(px), iy = Math.floor(py), fx = px - ix, fy = py - iy;
      const g = hg(px, py);
      dx = dx * o.inertia - g.gx * (1 - o.inertia);
      dy = dy * o.inertia - g.gy * (1 - o.inertia);
      const l = Math.hypot(dx, dy); if (l < 1e-6) break;
      dx /= l; dy /= l;
      px += dx; py += dy;
      if (px < 2 || py < 2 || px > N - 3 || py > N - 3) break;
      const dh = hg(px, py).h - g.h;
      const cap = Math.max(-dh * sp * water * o.capacity, o.minCap);
      const i = iy * N + ix;
      if (sed > cap || dh > 0) {
        const amt = dh > 0 ? Math.min(dh, sed) : (sed - cap) * o.deposit;
        sed -= amt;
        H[i] += amt * (1 - fx) * (1 - fy); H[i + 1] += amt * fx * (1 - fy);
        H[i + N] += amt * (1 - fx) * fy; H[i + N + 1] += amt * fx * fy;
      } else {
        const amt = Math.min((cap - sed) * o.erode, -dh, o.maxErode);
        for (let k = 0; k < bOff.length; k++) {
          const xx = ix + bOff[k][0], yy = iy + bOff[k][1];
          if (xx < 0 || yy < 0 || xx >= N || yy >= N) continue;
          const j = yy * N + xx, e = amt * bW[k];
          H[j] -= e; sed += e;
        }
      }
      sp = Math.sqrt(Math.max(0, sp * sp + dh * -o.gravity * 0.1));
      water *= 1 - o.evaporate;
    }
  }
}
