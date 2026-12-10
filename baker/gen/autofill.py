# Auto-fill a road design spec (design.json) for one square from OSM + a few numbers measured on the Survey outline.
# Shape comes from the OSM centrelines; the photo only supplies widths, the sideways offset of each carriageway,
# and where turn bays are. Everything here is meant to be edited by hand afterwards (roadgen.mjs builds from it).
#   WORK=/tmp/work/r1s ROUTE=routes/prosper-teel python3 autofill.py  -> $WORK/design.json
import os, sys, json, math
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'model'))
from common import *          # WD, ROUTE, lat, lon, H
import run2
import shapely
from shapely.geometry import Polygon

d = json.load(open(ROUTE + '/route.json')); nodes = d['net']['nodes']
lat0, lon0 = d['origin']; kx = 111320 * math.cos(math.radians(lat0)); kz = 110540
cx, cz = (lon - lon0) * kx, (lat0 - lat) * kz
RANK = {'trunk': 6, 'primary': 5, 'secondary': 4, 'tertiary': 3, 'unclassified': 2, 'residential': 2, 'living_street': 1, 'service': 0}
cls = lambda h: RANK.get((h or '').replace('_link', ''), -1)

# ways near the square; service ways only where they join a real street (driveways), not parking-lot aisles
allw = [w for w in d['net']['ways'] if cls(w['t'].get('highway')) >= 0]
street_nodes = {n for w in allw if cls(w['t'].get('highway')) > 0 for n in w['nds']}
def near(w, m):
    P = np.array([nodes[n][:2] for n in w['nds'] if n in nodes])
    return len(P) and ((abs(P[:, 0] - cx) < H + m) & (abs(P[:, 1] - cz) < H + m)).any()
ways = [w for w in allw if near(w, 60) and (cls(w['t'].get('highway')) > 0 or (w['nds'][0] in street_nodes or w['nds'][-1] in street_nodes))]
CH = run2.chains(ways, nodes)
# one-way carriageways of the same road join straight through crossings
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

# junctions: nodes where three or more way-ends/middles meet, grouped (a divided road gives 2+ nodes per junction)
deg = {}
for w in ways:
    for k, nd in enumerate(w['nds']): deg[nd] = deg.get(nd, 0) + (1 if k in (0, len(w['nds']) - 1) else 2)
Jn = [np.array(nodes[k][:2]) for k, g in deg.items() if g >= 3 and k in nodes and abs(nodes[k][0] - cx) < H + 20 and abs(nodes[k][1] - cz) < H + 20]
groups = []
for j in Jn:
    for g in groups:
        if min(np.hypot(*(np.array(g) - j).T)) < 35: g.append(j); break
    else: groups.append([j])

pm = json.load(open(WD + '/pave_model.json'))
PAVE = None
for r in pm['rings']:
    g = Polygon(r).buffer(0)
    PAVE = g if PAVE is None else PAVE.symmetric_difference(g)
shapely.prepare(PAVE)
COV = [tuple(b) for b in pm.get('coverage', [[cx - H + 20, cz - H + 20, cx + H - 20, cz + H - 20]])]
incov = lambda p: any(b[0] + 3 < p[0] < b[2] - 3 and b[1] + 3 < p[1] < b[3] - 3 for b in COV)

def resample(P, step=1.0):
    P = np.asarray(P, float); l = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(P, axis=0).T))])
    u = np.arange(0, l[-1] + 1e-6, step)
    return np.c_[np.interp(u, l, P[:, 0]), np.interp(u, l, P[:, 1])], u

def frames(A):
    T = np.gradient(A, axis=0); T /= np.linalg.norm(T, axis=1)[:, None]
    return T, np.c_[-T[:, 1], T[:, 0]]          # right of travel (x east, z south)

def reach(p, n, maxd=22.0):
    t = np.arange(0, maxd, 0.1); q = p[None] + t[:, None] * n[None]
    ins = shapely.contains_xy(PAVE, q[:, 0], q[:, 1])
    if not ins[0]: return np.nan
    o = np.where(~ins)[0]
    return t[o[0]] if len(o) else np.nan

def runs(mask):
    i = np.where(mask)[0]
    if not len(i): return []
    return [(a[0], a[-1]) for a in np.split(i, np.where(np.diff(i) > 1)[0] + 1)]

out_roads = []
for k, c in enumerate(CH):
    P = np.array(c['P'], float); t = c['t']; h = t.get('highway', ''); ow = t.get('oneway') == 'yes'
    if len(P) < 2: continue
    A, s = resample(P); T, R = frames(A)
    dJ = np.min([np.hypot(*(A - j).T) for j in Jn], axis=0) if Jn else np.full(len(A), 1e9)
    meas = np.array([incov(p) for p in A])
    dl = np.array([reach(A[i], -R[i]) if meas[i] else np.nan for i in range(len(A))])
    dr = np.array([reach(A[i], R[i]) if meas[i] else np.nan for i in range(len(A))])
    clear = (dJ > (28 if ow else 13)) & np.isfinite(dl) & np.isfinite(dr)
    rd = {'id': f'w{k}', 'name': t.get('name', ''), 'highway': h, 'rank': cls(h), 'oneway': ow,
          'pts': [[round(float(x), 2), round(float(z), 2)] for x, z in P]}
    if clear.sum() >= 10 and cls(h) > 0:
        bl, br = float(np.percentile(dl[clear], 20)), float(np.percentile(dr[clear], 20))   # low: bays widen it
        width = bl + br; rd['shift'] = round((br - bl) / 2, 2); rd['measured_m'] = int(clear.sum())
    else:
        width = {0: 6.0, 1: 7.0, 2: 9.5}.get(cls(h), 7.4 if ow else 12.0); bl = br = width / 2; rd['shift'] = 0.0; rd['measured_m'] = 0
    if ow:
        n = max(1, int(round(width / 3.6))); rd['lanes'] = n; rd['lane_w'] = round(min(3.9, max(3.3, width / n)), 2)
        bays = []
        for side, dd, base in (('left', dl, bl), ('right', dr, br)):
            ex = np.where(np.isfinite(dd), dd - base, 0.0)
            for a, b in runs(ex > 2.3):
                if b - a < 12: continue
                w = float(np.median(ex[a:b + 1]))
                if dJ[min(b + 3, len(dJ) - 1)] >= dJ[max(a - 3, 0)]: continue     # only bays that run into a junction
                a0 = a
                while a0 > 0 and np.isfinite(dd[a0 - 1]) and dd[a0 - 1] - base > 0.4: a0 -= 1
                bays.append({'side': side, 'from_m': float(s[a]), 'taper_m': float(max(18, s[a] - s[a0])), 'width': round(min(3.7, max(3.0, w)), 2)})
        rd['bays'] = bays
    else:
        rd['width'] = round(max(5.5, min(13.0, width)), 2)
    out_roads.append(rd)

SPECS = json.load(open(ROUTE + '/junctions.json'))['junctions'] if os.path.exists(ROUTE + '/junctions.json') else []
def junction(g):
    at = np.mean(g, axis=0)
    sig = any(math.hypot(s_['x'] - at[0], s_['z'] - at[1]) < 45 for s_ in d['signals'])
    j = {'id': '', 'at': [round(float(at[0]), 2), round(float(at[1]), 2)], 'control': 'signal' if sig else 'minor_stop', 'crosswalks': sig}
    # hand-written junction specs (routes/<id>/junctions.json): lanes per approach, crosswalks
    for sp in SPECS:
        sx, sz = (sp['lon'] - lon0) * kx, (lat0 - sp['lat']) * kz
        if math.hypot(sx - at[0], sz - at[1]) < 40:
            j['name'] = sp['name']; j['approaches'] = sp['approaches']; j['control'] = sp.get('control', 'signal'); j['crosswalks'] = bool(sp.get('crosswalks', True))
    return j
J_out = [junction(g) for g in groups]
for i, j in enumerate(J_out): j['id'] = f'j{i}'
out = {'name': name, 'centre': [round(cx, 2), round(cz, 2)], 'H': H, 'coverage': [[round(cx - H, 2), round(cz - H, 2), round(cx + H, 2), round(cz + H, 2)]],
       'defaults': {'corner_radius': 9.0, 'minor_radius': 6.0, 'nose_radius': 3.8, 'nose_setback': 4.0, 'crosswalk_w': 3.0, 'stop_setback': 1.2, 'dash': [3.0, 9.0]},
       'roads': out_roads, 'junctions': J_out}
json.dump(out, open(WD + '/design.json', 'w'), indent=1)
for r in out_roads:
    print(r['id'], r['name'], r['highway'], 'oneway' if r['oneway'] else 'two-way', 'shift', r['shift'], 'meas', r['measured_m'], {k: r[k] for k in ('lanes', 'lane_w', 'width', 'bays') if k in r})
print('junctions', [(j['at'], j['control']) for j in J_out])
