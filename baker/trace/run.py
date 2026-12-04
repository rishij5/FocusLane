"""Trace every drivable road of a baked route on Esri World Imagery and write routes/<id>/trace.json.

  python baker/trace/run.py routes/prosper-teel [--zoom 20] [--offline probe/out/first-st]

Tiles are cached under .cache/esri/<z>/<x>/<y>.jpg. Esri's terms allow tracing features from World Imagery to
create vector data; only measurements are kept (no imagery is stored in the route), and Esri is credited.
"""
import json, math, os, sys, time, io, argparse
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from PIL import Image, ImageDraw
sys.path.insert(0, os.path.dirname(__file__))
import tracer

UA = 'FocusLane-route-baker/0.2 (https://github.com/rishij5/FocusLane)'
URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
SKIP = {'footway', 'path', 'track', 'cycleway', 'pedestrian', 'steps', 'construction', 'bridleway', 'proposed'}

def is_placeholder(a):
    # Esri's "Map data not yet available" tile: flat grey (204) with a little white text
    return a.std() < 3 or np.mean(np.all(np.abs(a - 204) < 6, axis=-1)) > 0.8


class Tiles:
    def __init__(self, z, cache, offline=None, levels=3):
        self.z, self.cache, self.offline, self.mem, self.N = z, cache, offline, {}, 2 ** z * 256
        self.coarser = Tiles(z - 1, cache, offline, levels - 1) if levels > 1 else None
    def file(self, x, y):
        if self.offline: return f'{self.offline}/esri_z{self.z}_{x}_{y}.jpg'
        return f'{self.cache}/{self.z}/{x}/{y}.jpg'
    def fetch(self, xy):
        """Fetch a tile; if it is a placeholder, fetch its parent at the next zoom out too (recursively)."""
        self._fetch(xy)
        if self.coarser is not None and not self.offline:
            f = self.file(*xy)
            try: bad = is_placeholder(np.asarray(Image.open(f).convert('RGB'), np.float32))
            except Exception: bad = True
            if bad: self.coarser.fetch((xy[0] // 2, xy[1] // 2))

    def _fetch(self, xy):
        x, y = xy; f = self.file(x, y)
        if os.path.exists(f) or self.offline: return
        os.makedirs(os.path.dirname(f), exist_ok=True)
        import urllib.request
        for k in range(4):
            try:
                req = urllib.request.Request(URL.format(z=self.z, x=x, y=y), headers={'User-Agent': UA})
                with urllib.request.urlopen(req, timeout=30) as r: b = r.read()
                open(f, 'wb').write(b); return
            except Exception as e:
                time.sleep(2 * (k + 1))
    def get(self, x, y):
        k = (x, y)
        if k not in self.mem:
            f = self.file(x, y)
            a = None
            if os.path.exists(f):
                try:
                    im = Image.open(f).convert('RGB'); a = np.asarray(im, np.float32)
                    if is_placeholder(a): a = None      # "map data not yet available" placeholder
                except Exception: a = None
            if len(self.mem) > 3000: self.mem.clear()
            self.mem[k] = a
        return self.mem[k]
    def pix(self, lat, lon):
        x = (lon + 180) / 360 * self.N
        r = np.radians(lat); y = (1 - np.log(np.tan(r) + 1 / np.cos(r)) / np.pi) / 2 * self.N
        return x, y
    def sample(self, lat, lon):
        px, py = self.pix(np.asarray(lat), np.asarray(lon)); px = px - 0.5; py = py - 0.5
        x0 = np.floor(px).astype(np.int64); y0 = np.floor(py).astype(np.int64); ax = (px - x0)[..., None]; ay = (py - y0)[..., None]
        out = np.zeros(px.shape + (3,), np.float32); ins = np.ones(px.shape, bool)
        def at(X, Y):
            tx, ty = X // 256, Y // 256; v = np.zeros(X.shape + (3,), np.float32)
            for key in set(zip(tx.ravel().tolist(), ty.ravel().tolist())):
                m = (tx == key[0]) & (ty == key[1]); a = self.get(*key)
                if a is None: ins[m] = False; continue
                v[m] = a[Y[m] - key[1] * 256, X[m] - key[0] * 256]
            return v
        out = (at(x0, y0) * (1 - ax) + at(x0 + 1, y0) * ax) * (1 - ay) + (at(x0, y0 + 1) * (1 - ax) + at(x0 + 1, y0 + 1) * ax) * ay
        if not ins.all() and self.coarser is not None:       # no photo at this zoom here: use the next zoom out
            o2, i2 = self.coarser.sample(np.asarray(lat)[~ins], np.asarray(lon)[~ins]); out[~ins] = o2; ins[~ins] = i2
        return out, ins

def main():
    ap = argparse.ArgumentParser(); ap.add_argument('route'); ap.add_argument('--zoom', type=int, default=20); ap.add_argument('--offline'); ap.add_argument('--cache', default='.cache/esri')
    ap.add_argument('--fetch-only', action='store_true')
    ap.add_argument('--near', type=float, default=0, help='only ways within this many metres of the route (0 = all)')
    a = ap.parse_args()
    d = json.load(open(f'{a.route}/route.json')); net = d['net']; lat0, lon0 = d['origin']
    kx, kz = 111320 * math.cos(math.radians(lat0)), 110540
    ll = lambda x, z: (lat0 - np.asarray(z) / kz, lon0 + np.asarray(x) / kx)
    T = Tiles(a.zoom, a.cache, a.offline)
    do = 156543.03 * math.cos(math.radians(lat0)) / 2 ** a.zoom
    def sample(X, Z):
        lat, lon = ll(X, Z); return T.sample(lat, lon)
    ways = [w for w in net['ways'] if w['t'].get('highway') not in SKIP]
    route = np.array([[p['x'], p['z']] for p in d['route']])
    if a.near > 0:
        def close(w):
            P = np.array([net['nodes'][i][:2] for i in w['nds'] if i in net['nodes']])
            return len(P) and np.min(np.hypot(P[:, None, 0] - route[None, ::5, 0], P[:, None, 1] - route[None, ::5, 1])) < a.near
        ways = [w for w in ways if close(w)]
    # junction nodes (3+ road ends meet)
    deg = {}
    for w in ways:
        for k, n in enumerate(w['nds']): deg[n] = deg.get(n, 0) + (1 if k in (0, len(w['nds']) - 1) else 2)
    J = np.array([net['nodes'][n][:2] for n, g in deg.items() if g >= 3 and n in net['nodes']] or [[1e9, 1e9]])
    near_j = lambda x, z: bool(np.min(np.hypot(J[:, 0] - x, J[:, 1] - z)) < 22)
    # fetch the tiles every way needs
    if not a.offline:
        need = set(); t = 256 * do
        for w in ways:
            P = [net['nodes'][i] for i in w['nds'] if i in net['nodes']]
            for p, q in zip(P, P[1:]):
                L = math.hypot(q[0] - p[0], q[1] - p[1]); n = max(1, int(L / (t / 3)))
                for k in range(n + 1):
                    x = p[0] + (q[0] - p[0]) * k / n; z = p[1] + (q[1] - p[1]) * k / n
                    for dx in (-22, 0, 22):
                        for dz in (-22, 0, 22):
                            la, lo = ll(x + dx, z + dz); px, py = T.pix(la, lo); need.add((int(px // 256), int(py // 256)))
        print(f'  trace: {len(ways)} roads, {len(need)} tiles at zoom {a.zoom}', flush=True)
        t0 = time.time()
        with ThreadPoolExecutor(8) as ex: list(ex.map(T.fetch, sorted(need)))
        print(f'  trace: tiles ready in {time.time() - t0:.0f} s', flush=True)
    if a.fetch_only: return
    out = {}; nok = 0
    for w in ways:
        P = np.array([net['nodes'][i][:2] for i in w['nds'] if i in net['nodes']], float)
        if len(P) < 2: continue
        t = w['t']
        try: lanes = int(str(t.get('lanes', '0')).split(';')[0])
        except ValueError: lanes = 0
        ow = t.get('oneway') in ('yes', '1', '-1') or t.get('highway', '').endswith('_link')
        if not lanes: lanes = 2 if (not ow or t.get('highway') in ('primary', 'trunk', 'secondary')) else 1
        turns = len([x for x in t.get('turn:lanes', t.get('turn:lanes:forward', '')).split('|') if x != '' or True]) if t.get('turn:lanes') or t.get('turn:lanes:forward') else 0
        hw = max(lanes, turns) * 1.8 + 0.6
        r = tracer.trace_way(P, sample, do, hw, near_j)
        if not r: continue
        nok += 1
        st = r['stations']
        out[w['id']] = dict(conf=round(r['conf'], 2),
                            st=[[round(q['x'], 2), round(q['z'], 2), round(q['hw'], 2), 1 if q['ok'] else 0] for q in st],
                            lines=[[e['i'], [[round(L['o'], 2), 'sd'[L['kind'] == 'dashed'], 'wy'[L['color'] == 'yellow']] for L in e['lines']]] for e in r['lines'] if e['lines']])
    json.dump(dict(source=f'Esri World Imagery z{a.zoom}', ways=out), open(f'{a.route}/trace.json', 'w'), separators=(',', ':'))
    print(f'  trace: {nok}/{len(ways)} roads traced', flush=True)
    # check images: the photo with traced edges (magenta) and lane lines (cyan dashed / white solid / yellow)
    cdir = f'{a.route}/trace-check'; os.makedirs(cdir, exist_ok=True)
    spots = [(s['x'], s['z']) for s in d.get('signals', [])]
    acc = 0
    for i, p in enumerate(d['route']):
        if i: acc += math.hypot(p['x'] - d['route'][i - 1]['x'], p['z'] - d['route'][i - 1]['z'])
        if i == 0 or acc > 600: spots.append((p['x'], p['z'])); acc = 0
    kept = []
    for s in spots:
        if all(math.hypot(s[0] - k[0], s[1] - k[1]) > 120 for k in kept): kept.append(s)
    for n, (cx, cz) in enumerate(kept[:24]):
        S = 0.2; half = 70; m = int(2 * half / S)
        gx, gz = np.meshgrid(cx - half + np.arange(m) * S, cz - half + np.arange(m) * S)
        v, ins = sample(gx, gz)
        img = Image.fromarray(np.clip(v, 0, 255).astype(np.uint8)); dr = ImageDraw.Draw(img)
        P2 = lambda x, z: ((x - cx + half) / S, (z - cz + half) / S)
        for wid, r in out.items():
            st = r['st']
            if not any(abs(q[0] - cx) < half + 20 and abs(q[1] - cz) < half + 20 for q in st[::5]): continue
            for k, q in enumerate(st):
                if not q[3]: continue
                a2 = st[max(0, k - 1)]; b2 = st[min(len(st) - 1, k + 1)]
                tx, tz = b2[0] - a2[0], b2[1] - a2[1]; L = math.hypot(tx, tz) or 1; tx /= L; tz /= L
                for sd in (-1, 1):
                    p = P2(q[0] - tz * q[2] * sd, q[1] + tx * q[2] * sd); dr.ellipse([p[0] - 1.5, p[1] - 1.5, p[0] + 1.5, p[1] + 1.5], fill=(255, 0, 255))
            for i2, ls in r['lines']:
                if i2 >= len(st): continue
                q = st[i2]; a2 = st[max(0, i2 - 1)]; b2 = st[min(len(st) - 1, i2 + 1)]
                tx, tz = b2[0] - a2[0], b2[1] - a2[1]; L = math.hypot(tx, tz) or 1; tx /= L; tz /= L
                for o2, kind, col in ls:
                    p = P2(q[0] - tz * o2, q[1] + tx * o2)
                    c = (255, 220, 0) if col == 'y' else ((0, 255, 255) if kind == 'd' else (255, 255, 255))
                    dr.rectangle([p[0] - 2, p[1] - 2, p[0] + 2, p[1] + 2], outline=c)
        img.save(f'{cdir}/spot-{n:02d}.jpg', quality=85)
    print(f'  trace: wrote {len(kept[:24])} check images', flush=True)

if __name__ == '__main__':
    main()
