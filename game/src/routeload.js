// Baked real-map routes (FocusLane baker, github.com/rishij5/FocusLane). Each ships as routes/<id>.js
// (a script, since the page can't fetch files) holding route.json + terrain.bin.
export const ROUTES = [['loop', 'Hill Country loop'], ['johnson-city', 'Johnson City, TX'], ['prosper-teel', 'S Teel Pkwy, Prosper']];

function loadScript(src) {
  return new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = src; sc.onload = res; sc.onerror = () => rej(new Error('route file ' + src)); document.head.appendChild(sc); });
}
export async function loadRoute(id) {
  if (!(window.__ROUTES && window.__ROUTES[id])) await loadScript(`routes/${id}.js`);
  const pack = window.__ROUTES[id], data = pack.data;
  // re-centre on the route so the world grid is as small as it can be
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
  for (const p of data.route) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z); }
  const cx = Math.round((x0 + x1) / 2), cz = Math.round((z0 + z1) / 2);
  const mv = (o) => { o.x -= cx; o.z -= cz; }, mvp = (pts) => { for (const p of pts) { p[0] -= cx; p[1] -= cz; } };
  data.route.forEach(mv); data.roads.forEach((r) => mvp(r.pts));
  data.signals.forEach((s) => { mv(s); s.apps.forEach((a) => mvp(a.pts)); });
  for (const k of ['stops', 'yields', 'crossings', 'lamps', 'fuel']) (data[k] || []).forEach(mv);
  for (const k of ['buildings', 'parking']) (data[k] || []).forEach((b) => mvp(b.pts));
  if (data.net) for (const id in data.net.nodes) { const p = data.net.nodes[id]; p[0] -= cx; p[1] -= cz; }
  if (data.pave) {
    // one photo-built area: { coverage: [[x0,z0,x1,z1], ...], rings, paint, symbols } (older test files: areas with a box)
    if (!data.pave.areas) data.pave.areas = [{ coverage: data.pave.coverage, exclude: data.pave.exclude || [], rings: data.pave.rings, paint: data.pave.paint, symbols: data.pave.symbols, lanes: data.pave.lane_centres || [] }];
    for (const a of data.pave.areas) {
      if (!a.coverage) a.coverage = [a.box];
      a.coverage = a.coverage.map((b) => [b[0] - cx, b[1] - cz, b[2] - cx, b[3] - cz]);
      a.exclude = (a.exclude || []).map((e) => [e[0] - cx, e[1] - cz, e[2]]);
      for (const r of a.rings || []) for (const q of r) { q[0] -= cx; q[1] -= cz; }
      for (const l of a.paint || []) for (const q of l.pts) { q[0] -= cx; q[1] -= cz; }
      for (const m of a.symbols || []) { m.x -= cx; m.z -= cz; }
      for (const l of a.lanes || []) for (const q of l.pts) { q[0] -= cx; q[1] -= cz; }
      // quick point-in-coverage: rectangles bucketed on a 50 m grid
      const G = new Map(); for (const b of a.coverage) for (let i = Math.floor(b[0] / 50); i <= Math.floor(b[2] / 50); i++) for (let k = Math.floor(b[1] / 50); k <= Math.floor(b[3] / 50); k++) { const key = i + ',' + k; if (!G.has(key)) G.set(key, []); G.get(key).push(b); }
      // junctions on the edge of the photo-built area stay wholly map-built
      a.covers = (x, z) => (G.get(Math.floor(x / 50) + ',' + Math.floor(z / 50)) || []).some((b) => x > b[0] && x < b[2] && z > b[1] && z < b[3]) && !a.exclude.some((e) => (x - e[0]) ** 2 + (z - e[1]) ** 2 < e[2] * e[2]);
    }
  }
  if (data.trace) for (const id in data.trace.ways) for (const q of data.trace.ways[id].st) { q[0] -= cx; q[1] -= cz; }
  data.urban = data.urban ?? id === 'prosper-teel';   // curbs, gutters and sidewalks (later: from request.json)
  data.shift = [cx, cz];
  let height = null;
  if (data.terrain && pack.terrain) height = terrainSampler(data.terrain, Uint8Array.from(atob(pack.terrain), (c) => c.charCodeAt(0)), cx, cz);
  return { data, height };
}
// heights in metres above the route's lowest point: 2 m tiles near the route, 32 m grid out to 3 km, flat beyond
function terrainSampler(T, bytes, cx, cz) {
  const fine = new Uint16Array(bytes.buffer, 0, T.fineBytes / 2), coarse = new Uint16Array(bytes.buffer, T.fineBytes, T.coarseBytes / 2);
  const P = T.posts, S = T.tile, C = T.cell, idx = new Map();
  T.tiles.forEach(([tx, tz], i) => idx.set(tx * 100003 + tz, i));
  const K = T.coarse;
  const coarseAt = (x, z) => {
    const fx = Math.max(0, Math.min(K.w - 1.001, (x - K.x0) / K.cell)), fz = Math.max(0, Math.min(K.h - 1.001, (z - K.z0) / K.cell));
    const ix = Math.floor(fx), iz = Math.floor(fz), u = fx - ix, v = fz - iz;
    const g = (a, b) => { const q = coarse[b * K.w + a]; return q === 65535 ? NaN : q * T.scale - K.offset; };
    let a = g(ix, iz), b = g(ix + 1, iz), c = g(ix, iz + 1), d = g(ix + 1, iz + 1);
    const m = [a, b, c, d].find(Number.isFinite) ?? 0; if (!Number.isFinite(a)) a = m; if (!Number.isFinite(b)) b = m; if (!Number.isFinite(c)) c = m; if (!Number.isFinite(d)) d = m;
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
  };
  return (wx, wz) => {
    const x = wx + cx, z = wz + cz;
    const tx = Math.floor(x / S), tz = Math.floor(z / S), i = idx.get(tx * 100003 + tz);
    if (i !== undefined) {
      const fx = (x - tx * S) / C, fz = (z - tz * S) / C, ix = Math.min(P - 2, Math.floor(fx)), iz = Math.min(P - 2, Math.floor(fz)), u = fx - ix, v = fz - iz, o = i * P * P;
      const a = fine[o + iz * P + ix], b = fine[o + iz * P + ix + 1], c = fine[o + (iz + 1) * P + ix], d = fine[o + (iz + 1) * P + ix + 1];
      if (a !== 65535 && b !== 65535 && c !== 65535 && d !== 65535) return ((a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v) * T.scale;
    }
    return coarseAt(x, z);
  };
}
