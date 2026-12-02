// Local metric frame: x east, z south (matches the game), equirectangular around an origin.
// Good to ~0.1% over the 30-40 km a study route covers.
export function makeFrame(lat0, lon0) {
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180), kz = 110540;
  return {
    origin: [lat0, lon0],
    xy: (lat, lon) => [(lon - lon0) * kx, -(lat - lat0) * kz],
    ll: (x, z) => [lat0 - z / kz, lon0 + x / kx],
  };
}
export const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
// Douglas-Peucker in lat/lon degrees (only used to shorten query polylines)
export function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); let best = -1, bi = -1;
    const [ax, ay] = pts[a], [bx, by] = pts[b], L = Math.hypot(bx - ax, by - ay) || 1e-12;
    for (let i = a + 1; i < b; i++) { const d = Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) / L; if (d > best) { best = d; bi = i; } }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}
