// Probe imagery sources at a point: saves raw tiles and capture metadata under probe/out/<name>/
import { mkdirSync, writeFileSync } from 'node:fs';
const [lat, lon, name] = [+process.argv[2], +process.argv[3], process.argv[4] || 'spot'];
const out = `probe/out/${name}`; mkdirSync(out, { recursive: true });
const UA = 'FocusLane-route-baker/0.1 (https://github.com/rishij5/FocusLane)';
const log = [];
const tileXY = (z) => { const n = 2 ** z, x = (lon + 180) / 360 * n, r = lat * Math.PI / 180, y = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n; return [x, y]; };
async function get(url, file) {
  try { const r = await fetch(url, { headers: { 'User-Agent': UA } }); const b = Buffer.from(await r.arrayBuffer()); log.push([r.status, r.headers.get('content-type'), b.length, url]); if (r.ok && file) writeFileSync(`${out}/${file}`, b); return r.ok ? b : null; }
  catch (e) { log.push(['ERR', e.message, 0, url]); return null; }
}
// Esri World Imagery tiles: zooms and radius (m) from argv; default 19,20 over +-160 m
const ZS = (process.argv[5] || '19,20').split(',').map(Number), RAD = +(process.argv[6] || 160);
for (const z of ZS) {
  const [fx, fy] = tileXY(z), mpp = 156543.03 * Math.cos(lat * Math.PI / 180) / 2 ** z, nt = Math.ceil(RAD / (256 * mpp));
  const x0 = Math.floor(fx) - nt, y0 = Math.floor(fy) - nt, n = 2 * nt + 1;
  for (let dy = 0; dy < n; dy++) for (let dx = 0; dx < n; dx++)
    await get(`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y0 + dy}/${x0 + dx}`, `esri_z${z}_${x0 + dx}_${y0 + dy}.jpg`);
  writeFileSync(`${out}/esri_z${z}_origin.json`, JSON.stringify({ z, x0, y0, n, fx, fy }));
}
// capture metadata: date, resolution, source per scale layer
const meta = [];
for (let L = 0; L <= 20; L++) {
  const b = await get(`https://metadata.maptiles.arcgis.com/arcgis/rest/services/World_Imagery_Metadata/MapServer/${L}/query?geometry=${lon},${lat}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=false&f=json`);
  if (b) { try { const j = JSON.parse(b.toString()); if (j.features && j.features.length) meta.push({ layer: L, attrs: j.features[0].attributes }); } catch (e) {} }
}
writeFileSync(`${out}/esri_metadata.json`, JSON.stringify(meta, null, 1));
// Collin County / Prosper public imagery guesses (directories only)
for (const u of ['https://gis.collincountytx.gov/arcgis/rest/services?f=json', 'https://gis.collincountytx.gov/server/rest/services?f=json', 'https://maps.collincountytx.gov/arcgis/rest/services?f=json', 'https://gis.prospertx.gov/arcgis/rest/services?f=json', 'https://gis.prospertx.gov/server/rest/services?f=json'])
  await get(u, 'dir_' + u.replace(/[^a-z0-9]+/gi, '_').slice(8, 60) + '.json');
writeFileSync(`${out}/log.json`, JSON.stringify(log, null, 1));
console.log(log.map((l) => l.slice(0, 3).join(' ') + ' ' + l[3].slice(0, 110)).join('\n'));
