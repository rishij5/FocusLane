"""Tile a route into overlapping 300 m regions and build each one, then stitch them into one pave.json.

  python3 route_regions.py plan  <route dir> <out dir> [--from-m A --to-m B] [--every 220]
  python3 route_regions.py build <out dir>            (runs run_box.sh for every planned region that is not built yet)
  python3 route_regions.py merge <out dir> <pave.json>

Regions are centred on the route every `every` metres; a centre closer than 150 m to one already planned is skipped
(routes that come back the same way). Each region keeps only its inner box (20 m trimmed off each side by s8), and
where inner boxes overlap, the region planned first owns the overlap: the others are clipped to what is left, then all
pavement is unioned so the curbs join into one outline.
"""
import json, math, os, subprocess, sys
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
def plan(route, out, a=0, b=1e9, every=220):
    d = json.load(open(os.path.join(route, 'route.json'))); lat0, lon0 = d['origin']; kx = 111320 * math.cos(math.radians(lat0)); kz = 110540
    R = np.array([[p['x'], p['z']] for p in d['route']]); s = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(R, axis=0).T))])
    cents = []
    for t in np.arange(max(0, a), min(b, s[-1]), every):
        x, z = np.interp(t, s, R[:, 0]), np.interp(t, s, R[:, 1])
        if any(math.hypot(x - c[1], z - c[2]) < 150 for c in cents): continue
        cents.append((float(t), float(x), float(z)))
    os.makedirs(out, exist_ok=True); regs = []
    for i, (t, x, z) in enumerate(cents):
        wd = os.path.join(out, f'r{i:03d}'); os.makedirs(wd, exist_ok=True)
        box = dict(name=f'r{i:03d}', lat=lat0 - z / kz, lon=lon0 + x / kx, H=150, route_m=round(t, 1))
        json.dump(box, open(os.path.join(wd, 'box.json'), 'w')); regs.append(box)
    json.dump(dict(route=os.path.abspath(route), regions=regs), open(os.path.join(out, 'plan.json'), 'w'), indent=1)
    print(len(regs), 'regions planned')
def build(out):
    P = json.load(open(os.path.join(out, 'plan.json')))
    for r in P['regions']:
        wd = os.path.join(out, r['name'])
        if os.path.exists(os.path.join(wd, 'junctions.json')) or os.path.exists(os.path.join(wd, 'tidy.json')) and not os.path.exists(os.path.join(P['route'], 'junctions.json')): continue
        env = dict(os.environ, STEPS='1_mosaic 2_survey 5_outline 9_lanes2 10_tidy 11_junctions', ROUTE=P['route'])
        log = open(os.path.join(wd, 'build.log'), 'w')
        rc = subprocess.call(['bash', os.path.join(HERE, 'run_box.sh'), wd, '1'], env=env, stdout=log, stderr=subprocess.STDOUT)
        print(r['name'], 'at', r['route_m'], 'm:', 'ok' if rc == 0 and os.path.exists(os.path.join(wd, 'tidy.json')) else 'FAILED (see build.log)', flush=True)
def merge(out, dest):
    from shapely.geometry import Polygon, LineString, Point, box as sbox
    import math
    from shapely.ops import unary_union
    P = json.load(open(os.path.join(out, 'plan.json')))
    d = json.load(open(os.path.join(P['route'], 'route.json'))); nodes = d['net']['nodes']; deg = {}
    for w in d['net']['ways']:
        for k, nd in enumerate(w['nds']): deg[nd] = deg.get(nd, 0) + (1 if k in (0, len(w['nds']) - 1) else 2)
    JN = np.array([nodes[k][:2] for k, g in deg.items() if g >= 3 and k in nodes])
    lat0, lon0 = d['origin']; kx = 111320 * math.cos(math.radians(lat0)); kz = 110540
    regs = [r for r in P['regions'] if os.path.exists(os.path.join(out, r['name'], 'tidy.json'))]
    report = [(r['name'], 'not built') for r in P['regions'] if r not in regs]
    C = {r['name']: np.array([(r['lon'] - lon0) * kx, (lat0 - r['lat']) * kz]) for r in regs}
    boxes = {r['name']: json.load(open(os.path.join(out, r['name'], 'pave_model.json')))['coverage'][0] for r in regs}
    def halfplane(a, b, off):
        # the side of the line between region centres a and b that faces a; the cut is moved off metres toward b
        u = (b - a) / np.linalg.norm(b - a); m = (a + b) / 2 + u * off; n = np.array([-u[1], u[0]])
        return Polygon([m + n * 2000, m + n * 2000 - u * 2000, m - n * 2000 - u * 2000, m - n * 2000])
    def cut_offset(a, b):
        # where the cut crosses the road matters: keep it as far from any crossing as the overlap allows
        u = (b - a) / np.linalg.norm(b - a); best = (0, -1)
        for off in np.arange(-12, 12.1, 2.0):        # stay well inside the overlap of the two inner boxes
            m = (a + b) / 2 + u * off; dj = float(np.min(np.hypot(*(JN - m).T))) if len(JN) else 99
            if dj > best[1] + 1e-6: best = (off, dj)
        return best[0]
    pave = []; paint = []; symbols = []; lanes = []; cov = []
    for r in regs:
        f = os.path.join(out, r['name'], 'pave_model.json'); pm = json.load(open(f)); x0, z0, x1, z1 = pm['coverage'][0]; B = sbox(x0, z0, x1, z1)
        own = B
        for q in regs:
            if q is r: continue
            qb = boxes[q['name']]
            if not B.intersects(sbox(*qb)): continue
            a, b_ = C[r['name']], C[q['name']]
            if np.linalg.norm(b_ - a) < 1: continue
            off = cut_offset(a, b_) if r['name'] < q['name'] else -cut_offset(b_, a)
            own = own.intersection(halfplane(a, b_, off))
        if own.is_empty: continue
        g = None
        for rg in pm['rings']:
            p = Polygon(rg).buffer(0); g = p if g is None else g.symmetric_difference(p)
        if g is not None: pave.append(g.intersection(own))
        def clip_lines(items, key='pts'):
            outl = []
            for l in items:
                if len(l[key]) < 2: continue
                c = LineString(l[key]).intersection(own)
                for s_ in (c.geoms if hasattr(c, 'geoms') else [c]):
                    if not s_.is_empty and s_.geom_type == 'LineString' and s_.length > 1.0: outl.append(dict(l, **{key: np.array(s_.coords).round(3).tolist()}))
            return outl
        paint += clip_lines(pm['paint']); lanes += clip_lines(pm.get('lane_centres', []))
        symbols += [m for m in pm['symbols'] if own.contains(Point(m['x'], m['z']))]
        cov.append([x0, z0, x1, z1]); report.append((r['name'], 'ok'))
    U = unary_union(pave).buffer(0.3, join_style=2).buffer(-0.3, join_style=2)   # join the regions' curbs across the seams (closes slivers)
    rings = []
    for p in (U.geoms if hasattr(U, 'geoms') else [U]):
        if p.is_empty or p.geom_type != 'Polygon': continue
        rings.append(np.array(p.exterior.coords).round(2).tolist()); rings += [np.array(h.coords).round(2).tolist() for h in p.interiors]
    json.dump(dict(coverage=cov, rings=rings, paint=paint, symbols=symbols, lane_centres=lanes, exclude=[], source='road model (route regions)'), open(dest, 'w'))
    print('merged', sum(1 for _, s in report if s == 'ok'), 'regions:', len(rings), 'rings,', len(paint), 'paint pieces,', len(symbols), 'marks', '| missing:', [n for n, s in report if s != 'ok'])
if __name__ == '__main__':
    cmd = sys.argv[1]
    if cmd == 'plan':
        a = float(sys.argv[sys.argv.index('--from-m') + 1]) if '--from-m' in sys.argv else 0
        b = float(sys.argv[sys.argv.index('--to-m') + 1]) if '--to-m' in sys.argv else 1e9
        ev = float(sys.argv[sys.argv.index('--every') + 1]) if '--every' in sys.argv else 220
        plan(sys.argv[2], sys.argv[3], a, b, ev)
    elif cmd == 'build': build(sys.argv[2])
    elif cmd == 'merge': merge(sys.argv[2], sys.argv[3])
