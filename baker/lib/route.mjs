// Road graph, route finding and the lane/control data the game needs (port of the Johnson City prototype).
const DRIVE = new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link', 'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'residential', 'unclassified', 'living_street', 'service']);
const LW = 3.4;
const r2 = (v) => Math.round(v * 100) / 100;

export function laneInfo(tags, forward) {
  const h = tags.highway, ow = tags.oneway === 'yes' || tags.oneway === '1' || h === 'motorway' || h?.endsWith('_link') && tags.oneway !== 'no';
  const def = ow ? (['motorway', 'trunk', 'primary'].includes(h) ? 2 : 1) : (h === 'service' ? 1 : 2);
  const n = parseInt(String(tags.lanes || def).split(';')[0], 10) || def;
  if (ow) return { nf: n, nb: 0, ow: 1 };
  let nf = parseInt(tags['lanes:forward'], 10), nb = parseInt(tags['lanes:backward'], 10);
  if (!(nf > 0 && nb > 0)) { nf = Math.max(1, Math.floor(n / 2)); nb = Math.max(1, n - nf); }
  return forward ? { nf, nb, ow: 0 } : { nf: nb, nb: nf, ow: 0 };
}
export function speedOf(tags) {
  const m = /([\d.]+)\s*mph/.exec(tags.maxspeed || ''); if (m) return +m[1] * 0.44704;
  const k = /^([\d.]+)$/.exec(tags.maxspeed || ''); if (k) return +k[1] / 3.6;
  return { motorway: 31.3, trunk: 26.8, primary: 20.1, secondary: 20.1, tertiary: 17.9, residential: 13.4, service: 6.7 }[(tags.highway || '').replace('_link', '')] || 13.4;
}
export function buildGraph(osm, F) {
  const G = new Map(), xy = new Map();
  const P = (id) => { let p = xy.get(id); if (!p) { const n = osm.nodes.get(id); p = F.xy(n.lat, n.lon); xy.set(id, p); } return p; };
  for (const w of osm.ways) {
    const h = w.tags.highway; if (!DRIVE.has(h) || w.tags.access === 'private' || w.tags.area === 'yes') continue;
    const ow = laneInfo(w.tags, true).ow === 1 && w.tags.oneway !== '-1';
    const rev = w.tags.oneway === '-1';
    const cost = h === 'service' ? 25 : h === 'residential' ? 1.3 : 1;   // never cut through parking lots or gas stations
    for (let i = 0; i < w.nds.length - 1; i++) {
      const a = w.nds[i], b = w.nds[i + 1]; if (!osm.nodes.has(a) || !osm.nodes.has(b)) continue;
      const d = Math.hypot(P(b)[0] - P(a)[0], P(b)[1] - P(a)[1]);
      const add = (u, v, fw) => { if (!G.has(u)) G.set(u, []); G.get(u).push({ v, d, c: d * cost, way: w, fw }); };
      if (!rev) add(a, b, true);
      if (!ow || rev) add(b, a, false);
    }
  }
  return { G, P };
}
export function nearestNode(graph, x, z) {
  let best = null, bd = 1e18;
  for (const id of graph.G.keys()) { const p = graph.P(id), d = (p[0] - x) ** 2 + (p[1] - z) ** 2; if (d < bd) { bd = d; best = id; } }
  return best;
}
export function shortestPath(graph, s, t) {
  const D = new Map([[s, 0]]), prev = new Map(), heap = [[0, s]];
  const push = (e) => { heap.push(e); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  while (heap.length) {
    const [d, u] = pop(); if (u === t) break; if (d > D.get(u)) continue;
    for (const e of graph.G.get(u) || []) { const nd = d + e.c; if (nd < (D.get(e.v) ?? 1e18)) { D.set(e.v, nd); prev.set(e.v, { u, e }); push([nd, e.v]); } }
  }
  if (!prev.has(t) && s !== t) throw new Error(`no drivable path between ${s} and ${t}`);
  const nodes = [t], edges = [];
  while (nodes[nodes.length - 1] !== s) { const { u, e } = prev.get(nodes[nodes.length - 1]); edges.push(e); nodes.push(u); }
  return { nodes: nodes.reverse(), edges: edges.reverse() };
}
// everything the game needs, in local metres
export function packWorld(osm, F, graph, path, extra = {}) {
  const { nodes: rn, edges } = path;
  const route = rn.map((id, i) => {
    const e = edges[Math.min(i, edges.length - 1)], tg = e.way.tags, L = laneInfo(tg, e.fw), p = graph.P(id), ctl = osm.nodes.get(id).tags.highway;
    return { x: r2(p[0]), z: r2(p[1]), nf: L.nf, nb: L.nb, ow: L.ow, v: r2(speedOf(tg)), name: tg.name || tg.ref || '', ref: tg.ref || '', cls: tg.highway, ctl: ['traffic_signals', 'stop', 'give_way', 'crossing'].includes(ctl) ? ctl : null, id };
  });
  const routeEdges = new Set(); for (let i = 0; i < rn.length - 1; i++) { routeEdges.add(rn[i] + '>' + rn[i + 1]); routeEdges.add(rn[i + 1] + '>' + rn[i]); }
  const xyz = (id) => { const p = graph.P(id); return [r2(p[0]), r2(p[1])]; };
  const roads = [];
  for (const w of osm.ways) {
    const h = w.tags.highway; if (!DRIVE.has(h) || w.tags.area === 'yes') continue;
    const L = laneInfo(w.tags, true), ow = L.ow === 1;
    const hw = h === 'service' ? 2.6 : Math.max(3, (L.nf + L.nb) * LW / 2 + (['motorway', 'trunk', 'primary', 'secondary'].includes(h.replace('_link', '')) ? 0.3 : 0.1));
    const mark = ['service', 'residential', 'unclassified', 'living_street'].includes(h) ? 2 : ow ? 1 : 0;
    let run = [];
    const flush = () => { if (run.length > 1) roads.push({ pts: run.map(xyz), hw: r2(hw), mark, cls: h, name: w.tags.name || '', bridge: w.tags.bridge === 'yes' ? 1 : 0, layer: +(w.tags.layer || 0), ids: run }); run = []; };
    for (let i = 0; i < w.nds.length; i++) {
      const id = w.nds[i]; if (!osm.nodes.has(id)) { flush(); continue; }
      if (run.length && routeEdges.has(run[run.length - 1] + '>' + id)) { flush(); }
      run.push(id);
    }
    flush();
  }
  // signals with their approaches (for mast arms, stop bars, controller groups, cross traffic)
  const signals = [];
  for (const [id, n] of osm.nodes) {
    if (n.tags.highway !== 'traffic_signals') continue;
    const apps = [];
    for (const w of osm.ways) {
      const i = w.nds.indexOf(id); if (i < 0 || !DRIVE.has(w.tags.highway) || w.tags.highway === 'service') continue;
      const L0 = laneInfo(w.tags, true), ow = L0.ow === 1;
      for (const dir of [-1, 1]) {
        if (i + dir < 0 || i + dir >= w.nds.length) continue;
        const pts = []; let k = i, d = 0;
        while (k >= 0 && k < w.nds.length && d < 220) { if (!osm.nodes.has(w.nds[k])) break; if (k !== i) d += Math.hypot(...[0, 1].map((c) => graph.P(w.nds[k])[c] - graph.P(w.nds[k - dir])[c])); pts.push(w.nds[k]); k += dir; }
        if (pts.length < 2) continue;
        pts.reverse();
        const L = laneInfo(w.tags, dir === -1);
        apps.push({ way: w.id, name: w.tags.name || '', incoming: !ow || dir === -1, outgoing: !ow || dir === 1, pts: pts.map(xyz), hw: r2(Math.max(3, (ow ? L.nf : L.nf + L.nb) * LW / 2)), nf: L.nf, ow: L.ow });
      }
    }
    const [x, z] = xyz(id); signals.push({ id, x, z, apps });
  }
  const pointsOf = (pred) => [...osm.nodes].filter(([, n]) => pred(n.tags)).map(([id, n]) => { const p = F.xy(n.lat, n.lon); return { id, x: r2(p[0]), z: r2(p[1]), dir: n.tags.direction || null, tags: n.tags }; });
  const stops = pointsOf((t) => t.highway === 'stop').map(({ tags, ...r }) => r);
  const yields = pointsOf((t) => t.highway === 'give_way').map(({ tags, ...r }) => r);
  const crossings = pointsOf((t) => t.highway === 'crossing' && ['marked', 'zebra', 'traffic_signals', 'uncontrolled'].includes(t.crossing)).map(({ tags, dir, ...r }) => r);
  const lamps = pointsOf((t) => t.highway === 'street_lamp').map(({ tags, dir, ...r }) => r);
  const buildings = [], parking = [], fuel = [];
  for (const w of osm.ways) {
    const t = w.tags; if (!(t.building || t.amenity === 'parking' || t.amenity === 'fuel')) continue;
    const ids = w.nds.filter((id) => osm.nodes.has(id)); if (ids.length < 4) continue;
    const pts = ids.slice(0, -1).map((id) => { const n = osm.nodes.get(id), p = F.xy(n.lat, n.lon); return [r2(p[0]), r2(p[1])]; });
    if (t.building) {
      const lv = parseFloat(t['building:levels']); const h = t.height ? parseFloat(t.height) : lv ? lv * 3.6 + 1 : null;
      buildings.push({ pts, h, kind: t.building, name: t.name || '', shop: t.shop || t.amenity || '', roof: t['roof:shape'] || null, material: t['building:material'] || null });
    }
    if (t.amenity === 'parking') parking.push({ pts });
    if (t.amenity === 'fuel') { const c = pts.reduce((a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length], [0, 0]); fuel.push({ x: r2(c[0]), z: r2(c[1]), name: t.name || t.brand || 'Gas station' }); }
  }
  for (const [, n] of osm.nodes) if (n.tags.amenity === 'fuel') { const p = F.xy(n.lat, n.lon); fuel.push({ x: r2(p[0]), z: r2(p[1]), name: n.tags.name || n.tags.brand || 'Gas station' }); }
  // full drivable network for lane-accurate roads and junctions in the game
  const KEEP = ['highway', 'name', 'ref', 'lanes', 'lanes:forward', 'lanes:backward', 'lanes:both_ways', 'turn:lanes', 'turn:lanes:forward', 'turn:lanes:backward', 'width', 'oneway', 'maxspeed', 'bridge', 'layer', 'tunnel', 'junction', 'placement', 'sidewalk', 'surface', 'divider', 'service'];
  const netNodes = {}, netWays = [];
  for (const w of osm.ways) {
    if (!DRIVE.has(w.tags.highway) || w.tags.area === 'yes') continue;
    const nds = w.nds.filter((id) => osm.nodes.has(id)); if (nds.length < 2) continue;
    for (const id of nds) if (!netNodes[id]) { const p = graph.P(id), t = osm.nodes.get(id).tags; netNodes[id] = t.highway ? [r2(p[0]), r2(p[1]), t.highway] : [r2(p[0]), r2(p[1])]; }
    netWays.push({ id: w.id, nds, t: Object.fromEntries(KEEP.filter((k) => w.tags[k] !== undefined).map((k) => [k, w.tags[k]])) });
  }
  return { route, roads, signals, stops, yields, crossings, lamps, buildings, parking, fuel, net: { nodes: netNodes, ways: netWays }, ...extra };
}
