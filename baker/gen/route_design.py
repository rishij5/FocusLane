# One road design for a whole route: every street near the route, fitted as straights and curves, with widths,
# sideways offsets and turn bays measured wherever a Survey outline exists (defaults elsewhere), then the
# hand-written junction specs and per-road overrides applied.   -> design.json for roadgen.mjs
#   python3 route_design.py ROUTE_DIR OUT.json SURVEY_DIR [SURVEY_DIR ...]
import os, sys, json, math, glob, time
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'trace'))
import run2, align
import shapely
from shapely.geometry import Polygon

ROUTE, OUT, SURV = sys.argv[1], sys.argv[2], sys.argv[3:]
CW = 130.0          # corridor half-width (m): streets this close to the route are built
d = json.load(open(ROUTE + '/route.json')); nodes = d['net']['nodes']
lat0, lon0 = d['origin']; kx = 111320 * math.cos(math.radians(lat0)); kz = 110540
RANK = {'trunk': 6, 'primary': 5, 'secondary': 4, 'tertiary': 3, 'unclassified': 2, 'residential': 2, 'living_street': 1, 'service': 0}
cls = lambda h: RANK.get((h or '').replace('_link', ''), -1)
RT = np.array([[p['x'], p['z']] for p in d['route']])
RTd, _ = align.resample(RT, 5.0)
from scipy.spatial import cKDTree
KT = cKDTree(RTd)
dist_route = lambda P: KT.query(np.asarray(P, float))[0]

# ---- coverage: squares along the route (deduplicated on a 60 m grid) ----
cov, seen = [], set()
for p in align.resample(RT, 60.0)[0]:
    key = (round(p[0] / 60), round(p[1] / 60))
    if key in seen: continue
    seen.add(key); cov.append([round(p[0] - CW, 2), round(p[1] - CW, 2), round(p[0] + CW, 2), round(p[1] + CW, 2)])

# ---- streets near the route ----
allw = [w for w in d['net']['ways'] if cls(w['t'].get('highway')) >= 0]
street_nodes = {n for w in allw if cls(w['t'].get('highway')) > 0 for n in w['nds']}
def wpts(w): return np.array([nodes[n][:2] for n in w['nds'] if n in nodes])
ways = []
for w in allw:
    P = wpts(w)
    if len(P) < 2 or dist_route(P).min() > CW + 60: continue
    if cls(w['t'].get('highway')) == 0 and not (w['nds'][0] in street_nodes or w['nds'][-1] in street_nodes): continue   # parking aisles
    ways.append(w)
CH = run2.chains(ways, nodes)
changed = True
hd = lambda P, end: (P[-1] - P[max(0, len(P) - 4)]) if end else (P[min(len(P) - 1, 3)] - P[0])
while changed:
    changed = False
    for a in CH:
        if a['t'].get('oneway') != 'yes': continue
        for b in CH:
            if b is a or b['t'].get('oneway') != 'yes' or b['t'].get('name') != a['t'].get('name') or a['nds'][-1] != b['nds'][0]: continue
            u, v = hd(a['P'], 1), hd(b['P'], 0)
            if np.dot(u, v) / max(1e-9, np.linalg.norm(u) * np.linalg.norm(v)) < 0.9: continue
            a['nds'] = a['nds'] + b['nds'][1:]; a['P'] = np.concatenate([a['P'], b['P'][1:]]); CH.remove(b); changed = True; break
        if changed: break

# junction node groups
deg = {}
for w in ways:
    for k, nd in enumerate(w['nds']): deg[nd] = deg.get(nd, 0) + (1 if k in (0, len(w['nds']) - 1) else 2)
Jn = [np.array(nodes[k][:2]) for k, g in deg.items() if g >= 3 and k in nodes]
Jn = [j for j, dd in zip(Jn, dist_route(Jn)) if dd < CW + 20] if Jn else []
groups = []
for j in Jn:
    for g in groups:
        if min(np.hypot(*(np.array(g) - j).T)) < 35: g.append(j); break
    else: groups.append([j])
JK = cKDTree(np.array(Jn)) if Jn else None

# ---- Survey outlines: where each exists it is the measuring tape ----
SRC = []
for sd in SURV:
    pm = json.load(open(sd + '/pave_model.json')); P = None
    for r in pm['rings']:
        g = Polygon(r).buffer(0); P = g if P is None else P.symmetric_difference(g)
    shapely.prepare(P); SRC.append((P, [tuple(b) for b in pm['coverage']]))
def src_at(p):
    for P, bs in SRC:
        if any(b[0] + 3 < p[0] < b[2] - 3 and b[1] + 3 < p[1] < b[3] - 3 for b in bs): return P
    return None
def reach(P, p, n, maxd=22.0):
    t = np.arange(0, maxd, 0.1); q = p[None] + t[:, None] * n[None]
    ins = shapely.contains_xy(P, q[:, 0], q[:, 1])
    if not ins[0]: return np.nan
    o = np.where(~ins)[0]
    return t[o[0]] if len(o) else np.nan
def runs(mask):
    i = np.where(mask)[0]
    if not len(i): return []
    return [(a[0], a[-1]) for a in np.split(i, np.where(np.diff(i) > 1)[0] + 1)]
STD_LANE = np.array([3.0, 3.3, 3.6, 3.9])

out_roads = []; t0 = time.time()
for k, c in enumerate(CH):
    t = c['t']; h = t.get('highway', ''); ow = t.get('oneway') == 'yes'
    P = np.array(c['P'], float)
    # keep the part within the corridor (plus room for its ends)
    dd = dist_route(P); ok = dd < CW + 80
    if not ok.any() or len(P) < 2: continue
    i0, i1 = max(0, np.argmax(ok) - 1), min(len(P) - 1, len(ok) - 1 - np.argmax(ok[::-1]) + 1)
    P = P[i0:i1 + 1]
    A, s = align.resample(P, 1.0)
    T = np.gradient(A, axis=0); T /= np.linalg.norm(T, axis=1)[:, None]; R = np.c_[-T[:, 1], T[:, 0]]
    dJ = JK.query(A)[0] if JK is not None else np.full(len(A), 1e9)
    src = [src_at(p) for p in A]
    dl = np.array([reach(S_, A[i], -R[i]) if S_ is not None else np.nan for i, S_ in enumerate(src)])
    dr = np.array([reach(S_, A[i], R[i]) if S_ is not None else np.nan for i, S_ in enumerate(src)])
    clear = (dJ > (28 if ow else 13)) & np.isfinite(dl) & np.isfinite(dr)
    rd = {'id': f'w{k}', 'name': t.get('name', ''), 'highway': h, 'rank': cls(h), 'oneway': ow,
          'pts': [[round(float(x), 2), round(float(z), 2)] for x, z in P]}
    if clear.sum() >= 10 and cls(h) > 0:
        # robust: the narrow part of the road (bays only widen it), ignoring the narrowest few (cars, shadows)
        bl, br = float(np.percentile(dl[clear], 25)), float(np.percentile(dr[clear], 25))
        width = bl + br; rd['shift'] = round((br - bl) / 2, 2); rd['measured_m'] = int(clear.sum())
    else:
        width = {0: 6.0, 1: 7.0, 2: 9.5, 3: 7.4, 4: 7.4, 5: 7.4, 6: 7.4}.get(cls(h), 7.4) if ow or cls(h) < 3 else 12.0
        try: n_tag = int(str(t.get('lanes', '')).split(';')[0])
        except ValueError: n_tag = 0
        if ow and n_tag: width = n_tag * 3.6
        bl = br = width / 2; rd['shift'] = 0.0; rd['measured_m'] = 0
    if ow:
        n = max(1, int(round(width / 3.6)))
        rd['lanes'] = n; rd['lane_w'] = float(STD_LANE[np.argmin(np.abs(STD_LANE - width / n))])   # standard lane widths
        bays = []
        for side, dd_, base in (('left', dl, bl), ('right', dr, br)):
            ex = np.where(np.isfinite(dd_), dd_ - base, 0.0)
            for a, b in runs(ex > 2.3):
                if b - a < 12: continue
                w = float(np.median(ex[a:b + 1]))
                if dJ[min(b + 3, len(dJ) - 1)] >= dJ[max(a - 3, 0)]: continue
                bays.append({'side': side, 'from_m': float(s[a]), 'width': float(min(3.6, max(3.0, round(w / 0.3) * 0.3)))})
        rd['bays'] = bays
    else:
        rd['width'] = round(max(5.5, min(13.0, width)), 2)
    rd['align'] = align.fit(P)
    out_roads.append(rd)
print(f'{len(out_roads)} roads in {time.time() - t0:.0f} s', file=sys.stderr)

# both halves of a divided road share one lane width unless the photo clearly says otherwise
for a in out_roads:
    if not a['oneway']: continue
    for b in out_roads:
        if b is a or not b['oneway'] or b['name'] != a['name'] or not a['name']: continue
        if abs(a['lane_w'] - b['lane_w']) <= 0.3 and a['lanes'] == b['lanes']:
            w = max(a['lane_w'], b['lane_w']) if min(a['measured_m'], b['measured_m']) < 40 else a['lane_w']
            a['lane_w'] = b['lane_w'] = w

SPECS = json.load(open(ROUTE + '/junctions.json'))['junctions'] if os.path.exists(ROUTE + '/junctions.json') else []
def junction(g):
    at = np.mean(g, axis=0)
    sig = any(math.hypot(s_['x'] - at[0], s_['z'] - at[1]) < 45 for s_ in d['signals'])
    j = {'id': '', 'at': [round(float(at[0]), 2), round(float(at[1]), 2)], 'control': 'signal' if sig else 'minor_stop', 'crosswalks': sig}
    for sp in SPECS:
        sx, sz = (sp['lon'] - lon0) * kx, (lat0 - sp['lat']) * kz
        if math.hypot(sx - at[0], sz - at[1]) < 40:
            j.update({k_: v for k_, v in sp.items() if k_ not in ('lat', 'lon', 'draft', 'crosswalks')})
            j['crosswalks'] = bool(sp.get('crosswalks', True)); j.setdefault('control', 'signal')
    return j
J_out = [junction(g) for g in groups]
for i, j in enumerate(J_out): j['id'] = f'j{i}'

def _dir(r):
    v = np.array(r['pts'][-1]) - np.array(r['pts'][0])
    return ('E' if v[0] > 0 else 'W') if abs(v[0]) > abs(v[1]) else ('S' if v[1] > 0 else 'N')
# hand overrides: {"roads": [{"name": "...", "near": [lat, lon], "set": {...}}], "junctions": [...]}
OV = ROUTE + '/design_overrides.json'
if os.path.exists(OV):
    ov = json.load(open(OV))
    for o in ov.get('roads', []):
        nx, nz = (o['near'][1] - lon0) * kx, (lat0 - o['near'][0]) * kz
        hit = [r for r in out_roads if r['name'] == o['name'] and np.min(np.hypot(*(np.array(r['pts']) - [nx, nz]).T)) < o.get('within', 30)]
        if o.get('oneway_dir'): hit = [r for r in hit if r['oneway'] and _dir(r) == o['oneway_dir']]
        for r in hit: r.update(o['set'])
        print('override', o['name'], len(hit), 'roads', file=sys.stderr)

out = {'name': d.get('name', ''), 'coverage': cov,
       'defaults': {'corner_radius': 9.0, 'minor_radius': 6.0, 'nose_radius': 3.8, 'nose_setback': 4.0, 'crosswalk_w': 3.0, 'stop_setback': 1.2, 'dash': [3.0, 9.0]},
       'roads': out_roads, 'junctions': J_out}
json.dump(out, open(OUT, 'w'))
print(f'{len(out_roads)} roads, {len(J_out)} junctions, {len(cov)} coverage squares', file=sys.stderr)
