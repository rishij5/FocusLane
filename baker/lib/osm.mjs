import { readFileSync } from 'node:fs';
import { XMLParser } from 'fast-xml-parser';
// Normalised OSM data: nodes Map(id -> {lat, lon, tags}), ways [{id, nds, tags}]
export function fromOverpass(json) {
  const nodes = new Map(), ways = [];
  for (const e of json.elements) {
    if (e.type === 'node') nodes.set(String(e.id), { lat: e.lat, lon: e.lon, tags: e.tags || {} });
    else if (e.type === 'way') ways.push({ id: String(e.id), nds: e.nodes.map(String), tags: e.tags || {} });
  }
  return { nodes, ways };
}
export function fromOsmXml(file) {
  const p = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (n) => ['node', 'way', 'nd', 'tag', 'relation', 'member'].includes(n) });
  const d = p.parse(readFileSync(file, 'utf8')).osm;
  const tags = (t) => Object.fromEntries((t || []).map((x) => [x.k, x.v]));
  const nodes = new Map(), ways = [];
  for (const n of d.node || []) nodes.set(String(n.id), { lat: +n.lat, lon: +n.lon, tags: tags(n.tag) });
  for (const w of d.way || []) ways.push({ id: String(w.id), nds: (w.nd || []).map((x) => String(x.ref)), tags: tags(w.tag) });
  return { nodes, ways };
}
// corridor query: everything the game builds, within r metres of a polyline
export function corridorQuery(latlons, r) {
  const line = latlons.map((p) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`).join(',');
  const a = `(around.r:${r},${line})`;
  return `[out:json][timeout:180];
(
  way${a}[highway];
  way${a}[building];
  way${a}[amenity=parking];
  way${a}[landuse];
  way${a}[waterway];
  node${a}[highway~"^(traffic_signals|stop|give_way|crossing|street_lamp)$"];
  node${a}[amenity=fuel];
  way${a}[amenity=fuel];
);
(._;>;);
out body;`;
}
