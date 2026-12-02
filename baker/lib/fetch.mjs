// Network access (runs in GitHub Actions, which can reach these services).
const UA = 'FocusLane-route-baker/0.1 (https://github.com/rishij5/FocusLane)';
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];

async function retry(fn, tries = 4) {
  let err;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { err = e; console.warn(`  retry ${i + 1}: ${e.message}`); await new Promise((r) => setTimeout(r, 4000 * (i + 1))); }
  }
  throw err;
}
export async function overpass(query) {
  return retry(async () => {
    for (const url of OVERPASS) {
      const r = await fetch(url, { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query) });
      if (r.ok) return r.json();
      console.warn(`  overpass ${url}: HTTP ${r.status}`);
    }
    throw new Error('all Overpass servers failed');
  });
}
// OSRM public demo server: light, non-commercial use; only used to find the corridor for waypoint routes
export async function osrmRoute(lonlats) {
  const path = lonlats.map((p) => `${p[0]},${p[1]}`).join(';');
  return retry(async () => {
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${path}?overview=full&geometries=geojson`, { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`OSRM HTTP ${r.status}`);
    const j = await r.json(); if (!j.routes || !j.routes.length) throw new Error('OSRM: no route');
    return j.routes[0].geometry.coordinates;   // [lon, lat]
  });
}
// USGS 3DEP elevation (public domain): one float32 GeoTIFF for a lat/lon box
export async function demTile(minLon, minLat, maxLon, maxLat, w, h) {
  const q = new URLSearchParams({ bbox: `${minLon},${minLat},${maxLon},${maxLat}`, bboxSR: '4326', imageSR: '4326', size: `${w},${h}`, format: 'tiff', pixelType: 'F32', noDataInterpretation: 'esriNoDataMatchAny', interpolation: 'RSP_BilinearInterpolation', f: 'image' });
  return retry(async () => {
    const r = await fetch(`https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage?${q}`, { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`3DEP HTTP ${r.status}`);
    const ct = r.headers.get('content-type') || '';
    if (!/tiff|octet/.test(ct)) throw new Error(`3DEP returned ${ct}: ${(await r.text()).slice(0, 200)}`);
    return new Uint8Array(await r.arrayBuffer());
  });
}
