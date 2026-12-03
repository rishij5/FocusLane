// FocusLane route baker: node baker/bake.mjs routes/<id>
// Reads routes/<id>/request.json, downloads map + elevation data, writes routes/<id>/route.json + terrain.bin
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFrame, simplify } from './lib/geo.mjs';
import { overpass, osrmRoute } from './lib/fetch.mjs';
import { fromOverpass, fromOsmXml, corridorQuery } from './lib/osm.mjs';
import { buildGraph, nearestNode, shortestPath, packWorld } from './lib/route.mjs';
import { bakeTerrain } from './lib/terrain.mjs';
import { measureRoads, applyMeasurements, checkImage } from './lib/naip.mjs';
import { mkdirSync } from 'node:fs';

const dir = process.argv[2];
if (!dir || !existsSync(join(dir, 'request.json'))) { console.error('usage: node baker/bake.mjs routes/<id>   (needs routes/<id>/request.json)'); process.exit(1); }
const req = JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8'));
const corridor = req.corridor_m || 350;
console.log(`Baking "${req.name}" (${req.mode})`);

// 1) where does the route go? -> waypoints [lat, lon]
let waypoints = req.waypoints || [], line = null;
if (req.mode === 'follow_road') {
  const area = req.place.split(',')[0].trim();
  const q = `[out:json][timeout:120];area["name"="${area}"]["boundary"="administrative"]->.a;way(area.a)[highway]["name"~"${req.road_regex || req.road}",i];out geom;`;
  const j = await overpass(q);
  const pts = j.elements.flatMap((w) => w.geometry.map((g) => [g.lat, g.lon]));
  if (!pts.length) throw new Error(`no road named ${req.road} in ${req.place}`);
  // the two map points farthest apart are the road's ends
  let a = pts[0], b = pts[0], best = -1;
  for (const p of pts) for (const q2 of pts) { const d = (p[0] - q2[0]) ** 2 + ((p[1] - q2[1]) * 0.86) ** 2; if (d > best) { best = d; a = p; b = q2; } }
  if (req.start === 'north' ? a[0] < b[0] : a[0] > b[0]) [a, b] = [b, a];   // default: drive north (start at the south end)
  waypoints = [a, b];
  line = pts;
}
if (req.mode === 'waypoints' || !line) {
  if (req.mode !== 'osm_file') line = (await osrmRoute(waypoints.map((p) => [p[1], p[0]]))).map((c) => [c[1], c[0]]);
}
if (req.roundtrip) waypoints = [...waypoints, ...waypoints.slice(0, -1).reverse()];

// 2) map data along the corridor
const lat0 = waypoints.reduce((a, p) => a + p[0], 0) / waypoints.length, lon0 = waypoints.reduce((a, p) => a + p[1], 0) / waypoints.length;
const F = makeFrame(+lat0.toFixed(5), +lon0.toFixed(5));
let osm;
if (req.mode === 'osm_file') osm = fromOsmXml(join(dir, req.osm_file));
else {
  const qline = simplify(line, 0.0004);
  console.log(`  map data: corridor ${corridor} m around ${qline.length} points`);
  osm = fromOverpass(await overpass(corridorQuery(qline, corridor)));
}
console.log(`  ${osm.nodes.size} nodes, ${osm.ways.length} ways`);

// 3) route through the real road graph
const graph = buildGraph(osm, F);
const wpNodes = waypoints.map(([lat, lon]) => { const [x, z] = F.xy(lat, lon); return nearestNode(graph, x, z); });
let path = { nodes: [wpNodes[0]], edges: [] };
for (let i = 0; i < wpNodes.length - 1; i++) { const p = shortestPath(graph, wpNodes[i], wpNodes[i + 1]); path.nodes.push(...p.nodes.slice(1)); path.edges.push(...p.edges); }
const world = packWorld(osm, F, graph, path);
const len = world.route.reduce((a, p, i) => i ? a + Math.hypot(p.x - world.route[i - 1].x, p.z - world.route[i - 1].z) : 0, 0);
console.log(`  route ${(len / 1609.34).toFixed(2)} mi, ${world.signals.length} signals, ${world.stops.length} stop signs, ${world.buildings.length} buildings, ${world.fuel.length} gas stations`);

// 4) elevation
let terrain = null;
if ((req.mode !== 'osm_file' || req.elevation) && !process.env.BAKER_OFFLINE) {
  const t = await bakeTerrain(F, world.route.map((p) => [p.x, p.z]), { corridor });
  world.route.forEach((p, i) => { p.y = t.routeH[i]; });
  const fine = Buffer.from(t.fine.buffer), coarse = Buffer.from(t.coarse.buffer);
  writeFileSync(join(dir, 'terrain.bin'), Buffer.concat([fine, coarse]));
  terrain = { ...t.meta, file: 'terrain.bin', fineBytes: fine.length, coarseBytes: coarse.length };
  console.log(`  terrain: ${t.meta.tiles.length} tiles, relief ${t.meta.min.toFixed(1)} to ${t.meta.max.toFixed(1)} m`);
}

// 5) aerial photos: measure where each road really is and how wide its pavement is
let naip = null;
if (world.net && req.naip !== false && !process.env.BAKER_OFFLINE) {
  const orig = JSON.parse(JSON.stringify(world.net.nodes));
  const M = await measureRoads(F, world.net);
  applyMeasurements(world.net, M);
  naip = M.stats;
  console.log(`  naip: ${M.stats.accepted}/${M.stats.stations} cross-sections usable, median node shift ${M.stats.medianShift} m (90% under ${M.stats.p90Shift} m)`);
  // check images: every signal, plus every 600 m along the route
  const cdir = join(dir, 'naip-check'); mkdirSync(cdir, { recursive: true });
  const spots = world.signals.map((p) => [p.x, p.z]);
  let acc = 0; world.route.forEach((p, i) => { if (i) acc += Math.hypot(p.x - world.route[i - 1].x, p.z - world.route[i - 1].z); if (acc >= 600 || i === 0) { spots.push([p.x, p.z]); acc = 0; } });
  const kept = []; for (const s of spots) if (!kept.some((k) => Math.hypot(k[0] - s[0], k[1] - s[1]) < 120)) kept.push(s);
  kept.forEach(([x, z], i) => writeFileSync(join(cdir, `spot-${String(i).padStart(2, '0')}.png`), checkImage(M, world.net, orig, x, z)));
  // a few raw photo tiles, so the measuring can be tuned without network access
  const sdir = join(dir, 'naip-samples'); mkdirSync(sdir, { recursive: true });
  const seen = new Set();
  for (const [x, z] of kept.slice(0, 12)) {
    const i = Math.floor(x / 500), k = Math.floor(z / 500), id = i + '_' + k; if (seen.has(id) || seen.size >= 4) continue; seen.add(id);
    const S = M.store.sample(i, k); if (!S) continue;
    writeFileSync(join(sdir, `tile_${id}.png`), S.png); writeFileSync(join(sdir, `tile_${id}.json`), JSON.stringify({ i, k, bbox: S.bbox, w: S.w, h: S.h, origin: F.origin }));
  }
  console.log(`  naip: wrote ${kept.length} check images`);
}

const out = {
  version: 1, name: req.name, origin: F.origin, lengthM: Math.round(len), terrain,
  credits: ['Map data © OpenStreetMap contributors (ODbL)', ...(terrain ? ['Elevation: USGS 3D Elevation Program'] : []), ...(naip ? ['Road geometry checked against USDA NAIP aerial imagery'] : [])],
  naip,
  bakedAt: new Date().toISOString(), request: req, ...world,
};
writeFileSync(join(dir, 'route.json'), JSON.stringify(out));
console.log(`  wrote ${join(dir, 'route.json')} (${(JSON.stringify(out).length / 1024).toFixed(0)} KB)`);
