import { fromArrayBuffer } from 'geotiff';
import { demTile } from './fetch.mjs';
// Real ground heights from USGS 3DEP. Fetched in ~1 km lat/lon chunks at ~2 m, then resampled into
// 256 m local tiles (129 x 129 posts, 2 m apart) along the route corridor, plus a coarse 32 m grid
// for the hills out to the horizon.
const TILE = 256, POSTS = 129, CELL = TILE / (POSTS - 1);
export async function bakeTerrain(F, routeXY, opts = {}) {
  const corridor = opts.corridor || 350, CH = opts.chunkDeg || 0.009, PX = opts.chunkPx || 512;
  // which 256 m tiles does the corridor touch?
  const want = new Set();
  for (let i = 0; i < routeXY.length - 1; i++) {
    const a = routeXY[i], b = routeXY[i + 1], L = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.max(1, Math.ceil(L / 20));
    for (let k = 0; k <= n; k++) {
      const x = a[0] + (b[0] - a[0]) * k / n, z = a[1] + (b[1] - a[1]) * k / n;
      for (let tz = Math.floor((z - corridor) / TILE); tz <= Math.floor((z + corridor) / TILE); tz++)
        for (let tx = Math.floor((x - corridor) / TILE); tx <= Math.floor((x + corridor) / TILE); tx++) want.add(tx + ',' + tz);
    }
  }
  const tiles = [...want].map((k) => k.split(',').map(Number)).sort((p, q) => p[1] - q[1] || p[0] - q[0]);
  // DEM chunks (lat/lon grid) covering those tiles
  const chunks = new Map();
  const ck = (lat, lon) => `${Math.floor(lat / CH)},${Math.floor(lon / CH)}`;
  for (const [tx, tz] of tiles) for (const [x, z] of [[tx * TILE, tz * TILE], [(tx + 1) * TILE, tz * TILE], [tx * TILE, (tz + 1) * TILE], [(tx + 1) * TILE, (tz + 1) * TILE]]) { const [lat, lon] = F.ll(x, z); chunks.set(ck(lat, lon), null); }
  let done = 0;
  for (const key of chunks.keys()) {
    const [i, j] = key.split(',').map(Number), lat0 = i * CH, lon0 = j * CH;
    const buf = await demTile(lon0, lat0, lon0 + CH, lat0 + CH, PX, PX);
    const tif = await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)), img = await tif.getImage(), [data] = await img.readRasters();
    chunks.set(key, { lat0, lon0, data, w: img.getWidth(), h: img.getHeight() });
    if (++done % 10 === 0) console.log(`  elevation ${done}/${chunks.size}`);
  }
  const sample = (lat, lon) => {
    const c = chunks.get(ck(lat, lon)); if (!c) return NaN;
    const fx = (lon - c.lon0) / CH * c.w - 0.5, fy = (c.lat0 + CH - lat) / CH * c.h - 0.5;
    const x = Math.max(0, Math.min(c.w - 1.001, fx)), y = Math.max(0, Math.min(c.h - 1.001, fy)), ix = Math.floor(x), iy = Math.floor(y), u = x - ix, v = y - iy;
    const g = (a, b) => c.data[b * c.w + a];
    const h = (g(ix, iy) * (1 - u) + g(ix + 1, iy) * u) * (1 - v) + (g(ix, iy + 1) * (1 - u) + g(ix + 1, iy + 1) * u) * v;
    return h < -500 ? NaN : h;
  };
  // fine tiles
  const all = new Float32Array(tiles.length * POSTS * POSTS);
  let lo = 1e9, hi = -1e9;
  tiles.forEach(([tx, tz], t) => {
    for (let r = 0; r < POSTS; r++) for (let c = 0; c < POSTS; c++) {
      const [lat, lon] = F.ll(tx * TILE + c * CELL, tz * TILE + r * CELL); let h = sample(lat, lon);
      if (!Number.isFinite(h)) h = NaN; else { lo = Math.min(lo, h); hi = Math.max(hi, h); }
      all[(t * POSTS + r) * POSTS + c] = h;
    }
  });
  const base = Math.floor(lo), q = new Uint16Array(all.length);
  for (let i = 0; i < all.length; i++) q[i] = Number.isFinite(all[i]) ? Math.round((all[i] - base) * 10) : 65535;   // 0.1 m steps; 65535 = no data
  // coarse horizon grid: whole corridor bbox + 3 km, 32 m posts (one request)
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9; for (const p of routeXY) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]); }
  x0 -= 3000; x1 += 3000; z0 -= 3000; z1 += 3000;
  const C = 32, cw = Math.ceil((x1 - x0) / C) + 1, chh = Math.ceil((z1 - z0) / C) + 1;
  const [latN, lonW] = F.ll(x0, z0), [latS, lonE] = F.ll(x1, z1);
  // square pixels in degrees (otherwise the server widens the box), and map with the box it returns
  const cW = Math.min(cw, 4000), cH = Math.min(4000, Math.round(cW * (latN - latS) / (lonE - lonW)));
  const cbuf = await demTile(lonW, latS, lonE, latN, cW, cH);
  const ctif = await fromArrayBuffer(cbuf.buffer.slice(cbuf.byteOffset, cbuf.byteOffset + cbuf.byteLength)), cimg = await ctif.getImage(), [cd] = await cimg.readRasters(), W = cimg.getWidth(), Hh = cimg.getHeight();
  let cb = [lonW, latS, lonE, latN]; try { const b = cimg.getBoundingBox(); if (b && b.length === 4 && Math.abs(b[0] - lonW) < 0.05) cb = b; } catch (e) {}
  const coarse = new Uint16Array(cw * chh);
  for (let r = 0; r < chh; r++) for (let c = 0; c < cw; c++) {
    const [lat, lon] = F.ll(x0 + c * C, z0 + r * C);
    const fx = Math.min(W - 1, Math.max(0, Math.round((lon - cb[0]) / (cb[2] - cb[0]) * W - 0.5))), fy = Math.min(Hh - 1, Math.max(0, Math.round((cb[3] - lat) / (cb[3] - cb[1]) * Hh - 0.5)));
    const h = cd[fy * W + fx]; coarse[r * cw + c] = h > -500 ? Math.max(0, Math.round((h - base + 100) * 10)) : 65535;   // offset 100 m so lower hills fit
  }
  const routeH = routeXY.map(([x, z]) => { const [lat, lon] = F.ll(x, z); const h = sample(lat, lon); return Number.isFinite(h) ? Math.round((h - base) * 100) / 100 : null; });
  return {
    meta: { base, tile: TILE, posts: POSTS, cell: CELL, scale: 0.1, tiles, coarse: { x0, z0, cell: C, w: cw, h: chh, offset: 100 }, min: lo - base, max: hi - base, source: 'USGS 3DEP (public domain)' },
    fine: q, coarse, routeH,
  };
}
